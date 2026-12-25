/** How long the browser's PDF viewer may take to open a PDF before the screen says it did not. */
const LOAD_TIMEOUT_MS = 15_000;

/**
 * shown: the print dialog was asked for. not_loaded: the PDF never opened (a browser that saves PDFs instead of showing
 * them never loads the frame). refused: it opened, but the browser does not let the page print it.
 */
export type PrintOutcome = 'shown' | 'not_loaded' | 'refused';

/** Opens a PDF (a blob: URL) in a frame out of sight (.print-frame) and shows the browser's print dialog for it. */
export function showPrintDialog(frame: HTMLIFrameElement, url: string): Promise<PrintOutcome> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      frame.onload = null;
      resolve('not_loaded');
    }, LOAD_TIMEOUT_MS);
    frame.onload = () => {
      window.clearTimeout(timer);
      frame.onload = null;
      try {
        frame.contentWindow!.print();
        resolve('shown');
      } catch {
        resolve('refused');
      }
    };
    frame.src = url;
  });
}
