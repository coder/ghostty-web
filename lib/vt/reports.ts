import type { NativeAbi } from './abi';

/** OSC 7501. Text is plain, untrusted application output. An empty id is the root. */
export interface ProgramStatus {
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
  kind: 'none' | 'permission' | 'question' | 'auth';
  /** 0–100 or null when indeterminate. */
  progress: number | null;
  id: string;
  app: string;
  title: string;
  message: string;
}

/** OSC 9;4. A missing percentage is distinct from zero. */
export interface ProgressReport {
  state: 'remove' | 'set' | 'error' | 'indeterminate' | 'pause';
  progress: number | null;
}

/** CSI 8;rows;cols t. A zero dimension means keep its current value. */
export interface WindowResizeRequest {
  rows: number;
  cols: number;
}

export type TerminalReport =
  | { type: 'program-status'; data: ProgramStatus }
  | { type: 'progress'; data: ProgressReport }
  | { type: 'resize-request'; data: WindowResizeRequest };

/** The report and its strings are borrowed only until the WASM callback returns. */
export function copyReport(
  abi: NativeAbi,
  type: TerminalReport['type'],
  at: number
): TerminalReport | undefined {
  const layout = abi.layout;
  const view = abi.view();
  const percentage = (field: number) => {
    const value = view.getInt8(at + field);
    return value < 0 ? null : value;
  };
  switch (type) {
    case 'program-status': {
      const s = layout.programStatus;
      const state = s.states.get(view.getInt32(at + s.state, true));
      const kind = s.kinds.get(view.getInt32(at + s.kind, true));
      if (!state || !kind) return;
      return {
        type,
        data: {
          state,
          kind,
          progress: percentage(s.progress),
          id: abi.readStringAt(at + s.id),
          app: abi.readStringAt(at + s.app),
          title: abi.readStringAt(at + s.title),
          message: abi.readStringAt(at + s.message),
        },
      };
    }
    case 'progress': {
      const s = layout.progressReport;
      const state = s.states.get(view.getInt32(at + s.state, true));
      if (state) return { type, data: { state, progress: percentage(s.progress) } };
      return;
    }
    case 'resize-request': {
      const s = layout.resizeWindow;
      if (view.getInt32(at + s.tag, true) !== s.tags.GRID) return;
      const grid = at + s.value + s.grid;
      return {
        type,
        data: {
          rows: view.getUint16(grid + s.rows, true),
          cols: view.getUint16(grid + s.columns, true),
        },
      };
    }
  }
}
