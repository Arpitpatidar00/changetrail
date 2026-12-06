import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

function ch(): vscode.LogOutputChannel {
  channel ??= vscode.window.createOutputChannel('ChangeTrail', { log: true });
  return channel;
}

export const log = {
  info: (msg: string) => ch().info(msg),
  debug: (msg: string) => ch().debug(msg),
  warn: (msg: string) => ch().warn(msg),
  error: (msg: string, err?: unknown) =>
    ch().error(
      err instanceof Error
        ? `${msg}: ${err.message}\n${err.stack ?? ''}`
        : `${msg}${err ? `: ${String(err)}` : ''}`,
    ),
  show: () => ch().show(),
  /** Times an async operation at debug level. */
  async time<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const t = performance.now();
    try {
      return await fn();
    } finally {
      ch().debug(`${label} ${(performance.now() - t).toFixed(1)} ms`);
    }
  },
  dispose: () => channel?.dispose(),
};
