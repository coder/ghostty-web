/**
 * BrowserSurface: the browser apprt surface's DOM subscription lifetime.
 *
 * Upstream provenance (ghostty-org/ghostty @ 246f702876b924a1cb7cade1e99274d1470302fc):
 * - GTK `src/apprt/gtk/class/surface.zig`: the apprt surface owns the toolkit event sources
 *   that feed the core Surface (template callbacks bound at 3838-3856: focus, key, mouse,
 *   scroll, ...) and drops its signal connections in `dispose` (1877+), e.g. the scrollbar
 *   adjustment's signal group.
 * - `src/Surface.zig` `deinit` (801-825): input and render sources stop before the state
 *   they reach is released.
 *
 * Browser adaptation: DOM listeners are the toolkit event sources. This class owns focus containment and
 * listener lifetime, so teardown removes every one of them in one step and nothing registered
 * after disposal can resurrect input. Event decoding stays with the existing input and
 * selection handlers; this is not a second input or clipboard API.
 */
/** Standard DOM events by name, so typed handlers (MouseEvent, ClipboardEvent, ...) fit. */
export type BrowserSurfaceEventMap = HTMLElementEventMap & DocumentEventMap & WindowEventMap;

/** Host attributes `prepareHost` sets; each is restored to its prior value or absence. */
const HOST_ATTRIBUTES = ['tabindex', 'role', 'aria-label', 'aria-multiline', 'contenteditable'];
/**
 * Inline style longhands the surface owns on the host: the `outline` it removes and the
 * `cursor` link hover changes. Longhands, so restoring never rewrites a neighbor.
 */
const HOST_STYLE = ['outline-color', 'outline-style', 'outline-width', 'cursor'];

export class BrowserSurface {
  private listeners: Array<[EventTarget, string, EventListenerOrEventListenerObject, boolean]> = [];
  private isDisposed = false;
  private intersection?: IntersectionObserver;
  private unwatchResolution?: () => void;
  private restoreHost?: () => void;
  private owner?: BrowserSurface;
  private readonly scopes = new Set<BrowserSurface>();

  get disposed(): boolean {
    return this.isDisposed;
  }

  /**
   * Make `parent` the terminal's focusable editing target until disposal: focusable
   * (unless it already has a tabindex), an ARIA multiline textbox, contenteditable so
   * extensions such as Vimium leave its keys alone, and without a focus outline.
   * Call before any other host mutation: `dispose()` restores every owned attribute
   * and inline style longhand (including a hover cursor) to its value at this call,
   * and removes a style attribute the host did not have. Other style changes are kept.
   * Only the first call takes effect; ignored once disposed.
   */
  prepareHost(parent: HTMLElement): void {
    if (this.isDisposed || this.restoreHost) return;
    const { style } = parent;
    const hadStyle = parent.hasAttribute('style');
    const attributes = HOST_ATTRIBUTES.map((name) => [name, parent.getAttribute(name)] as const);
    const properties = HOST_STYLE.map(
      (name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)] as const
    );
    this.restoreHost = () => {
      for (const [name, value] of attributes) {
        if (value === null) parent.removeAttribute(name);
        else parent.setAttribute(name, value);
      }
      for (const [name, value, priority] of properties) {
        if (value) style.setProperty(name, value, priority);
        else style.removeProperty(name);
      }
      if (!hadStyle && !style.cssText) parent.removeAttribute('style');
    };
    if (!parent.hasAttribute('tabindex')) parent.setAttribute('tabindex', '0');
    parent.setAttribute('role', 'textbox');
    parent.setAttribute('aria-label', 'Terminal input');
    parent.setAttribute('aria-multiline', 'true');
    parent.setAttribute('contenteditable', 'true');
    style.outline = 'none';
  }

  /**
   * A listener scope for a component borrowing this surface. Disposing the scope removes
   * only its own listeners; disposing this surface disposes the scope too.
   */
  scope(): BrowserSurface {
    const scope = new BrowserSurface();
    if (this.isDisposed) {
      scope.dispose();
    } else {
      scope.owner = this;
      this.scopes.add(scope);
    }
    return scope;
  }

  /** `addEventListener`, removed again by `dispose()`. Ignored once disposed. */
  listen<K extends keyof BrowserSurfaceEventMap>(
    target: EventTarget,
    type: K,
    listener: (event: BrowserSurfaceEventMap[K]) => void,
    options?: AddEventListenerOptions | boolean
  ): void;
  /** Custom or nonstandard event names. */
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean
  ): void;
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | ((event: any) => void),
    options?: AddEventListenerOptions | boolean
  ): void {
    if (this.isDisposed) return;
    target.addEventListener(type, listener as EventListenerOrEventListenerObject, options);
    const capture = typeof options === 'boolean' ? options : options?.capture === true;
    this.listeners.push([target, type, listener, capture]);
  }

  /** Start visible until the browser says otherwise (observers may be missing or inert). */
  observeVisibility(canvas: HTMLCanvasElement, changed: (visible: boolean) => void): void {
    if (this.isDisposed) return;
    const doc = canvas.ownerDocument;
    let intersecting = true;
    let visible: boolean | undefined;
    const update = () => {
      const next = intersecting && !doc.hidden;
      if (this.isDisposed || visible === next) return;
      visible = next;
      changed(next);
    };
    this.listen(doc, 'visibilitychange', update);
    const Observer = doc.defaultView?.IntersectionObserver;
    if (Observer) {
      this.intersection = new Observer((entries) => {
        intersecting = entries[entries.length - 1].isIntersecting;
        update();
      });
      this.intersection.observe(canvas);
    }
    update();
  }

  /** Moving between displays can change DPR without a window resize. */
  observePixelRatio(canvas: HTMLCanvasElement, changed: () => void): void {
    const view = canvas.ownerDocument.defaultView;
    if (this.isDisposed || !view) return;
    let ratio = view.devicePixelRatio;
    const watch = () => {
      const query = view.matchMedia?.(`(resolution: ${ratio}dppx)`);
      query?.addEventListener?.('change', update);
      this.unwatchResolution = () => query?.removeEventListener?.('change', update);
    };
    const update = () => {
      if (this.isDisposed || view.devicePixelRatio === ratio) return;
      this.unwatchResolution?.();
      ratio = view.devicePixelRatio;
      watch();
      changed();
    };
    this.listen(view, 'resize', update);
    watch();
  }

  /** A transfer between the terminal's editing targets is not a blur. */
  static focusStaysInside(parent: HTMLElement, event: FocusEvent): boolean {
    const next = event.relatedTarget;
    const NodeType = parent.ownerDocument?.defaultView?.Node ?? Node;
    return next instanceof NodeType && parent.contains(next);
  }

  /** Toolkit focus adapter: internal DOM transfers are not Surface focus changes. */
  observeFocus(parent: HTMLElement, changed: (focused: boolean) => void): void {
    if (this.isDisposed) return;
    const containsActiveElement = () => {
      const root = parent.getRootNode();
      const active = 'activeElement' in root ? (root as Document | ShadowRoot).activeElement : null;
      return !!active && parent.contains(active);
    };
    this.listen(parent, 'focusin', () => changed(parent.ownerDocument.hasFocus()));
    this.listen(parent, 'focusout', (event) => {
      if (BrowserSurface.focusStaysInside(parent, event)) return;
      changed(false);
    });
    const view = parent.ownerDocument.defaultView;
    if (view) {
      this.listen(view, 'focus', () => changed(containsActiveElement()));
      this.listen(view, 'blur', () => changed(false));
    }
    changed(containsActiveElement() && parent.ownerDocument.hasFocus());
  }

  /**
   * Remove every listener registered through `listen` or a scope, then restore the
   * host prepared by `prepareHost`. Idempotent.
   */
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.owner?.scopes.delete(this);
    this.owner = undefined;
    for (const scope of [...this.scopes]) scope.dispose();
    this.intersection?.disconnect();
    this.intersection = undefined;
    this.unwatchResolution?.();
    this.unwatchResolution = undefined;
    const listeners = this.listeners;
    this.listeners = [];
    for (const [target, type, listener, capture] of listeners) {
      target.removeEventListener(type, listener, capture);
    }
    const restoreHost = this.restoreHost;
    this.restoreHost = undefined;
    restoreHost?.();
  }
}
