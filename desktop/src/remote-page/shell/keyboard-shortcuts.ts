function canUseShortcut(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.isComposing && !document.querySelector('[aria-modal="true"]');
}

export function isCommandKey(event: KeyboardEvent, key: string) {
  const hasCommand = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
  return hasCommand && event.key.toLowerCase() === key && canUseShortcut(event);
}

export function isMessageJump(event: KeyboardEvent) {
  const hasOnlyAlt = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  return hasOnlyAlt && ["PageUp", "PageDown"].includes(event.key) && canUseShortcut(event);
}
