type KeyEvent = { key: string; nativeEvent: Pick<KeyboardEvent, "isComposing" | "keyCode"> };

// WebKit can end composition just before dispatching the final IME keydown.
export function isComposing({ nativeEvent }: KeyEvent): boolean {
  return nativeEvent.isComposing || nativeEvent.keyCode === 229;
}

export function isEnter(event: KeyEvent): boolean {
  return event.key === "Enter" && !isComposing(event);
}
