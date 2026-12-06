/** Track OSC sequences so their BEL terminator cannot ring the terminal bell. */
export function trackTerminalBell(): (data: string) => boolean {
  let inOsc = false;
  let escaped = false;

  return (data) => {
    let rang = false;
    for (const char of data) {
      if (inOsc) {
        if (char === "\x07" || char === "\x9c" || char === "\x18" || char === "\x1a" ||
            (escaped && char === "\\")) {
          inOsc = false;
        }
      } else if (char === "\x9d" || (escaped && char === "]")) {
        inOsc = true;
      } else if (char === "\x07") {
        rang = true;
      }
      escaped = char === "\x1b";
    }
    return rang;
  };
}
