export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* Fall back for iOS Safari gesture/permission limits or non-HTTPS LAN origins */
  }
  if (typeof document === "undefined") return false;
  const previous = document.activeElement;
  const area = document.createElement("textarea");
  try {
    area.value = text;
    area.readOnly = true;
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
    document.body.appendChild(area);
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    if (typeof HTMLElement !== "undefined" && previous instanceof HTMLElement)
      previous.focus({ preventScroll: true });
  }
}
