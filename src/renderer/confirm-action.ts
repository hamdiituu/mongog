/** Ask before a change that cannot be undone. Not every webview has `window.confirm`. */
export async function confirmAction(message: string): Promise<boolean> {
  const confirm = window.mongog.system?.confirm;
  return confirm ? confirm(message) : window.confirm(message);
}
