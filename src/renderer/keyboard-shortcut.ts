/** Names the platform's command key, so a shortcut hint shows the key to press. */
const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

export const RUN_SHORTCUT = isMac ? '⌘↵' : 'Ctrl+Enter';
export const RUN_STATEMENT_SHORTCUT = isMac ? '⇧⌘↵' : 'Ctrl+Shift+Enter';
export const SEARCH_SHORTCUT = isMac ? '⌘K' : 'Ctrl+K';
