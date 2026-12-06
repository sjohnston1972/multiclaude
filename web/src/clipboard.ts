/** Copy text on both localhost and non-secure LAN pages. */
export async function copyToClipboard(text: string, doc = document): Promise<boolean> {
  const clipboard = doc.defaultView?.navigator.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Try the selection-based copy when clipboard access is denied.
    }
  }

  const focused = doc.activeElement;
  const input = doc.createElement("textarea");
  input.value = text;
  input.style.position = "fixed";
  input.style.top = "0";
  input.style.left = "0";
  input.style.opacity = "0";
  input.setAttribute("readonly", "");
  doc.body.appendChild(input);
  try {
    input.select();
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    input.remove();
    const HTMLElementClass = doc.defaultView?.HTMLElement;
    if (HTMLElementClass && focused instanceof HTMLElementClass) focused.focus();
  }
}
