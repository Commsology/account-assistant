import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderAsync, type ResvgRenderOptions } from '@resvg/resvg-js';

const fontDir = join(dirname(fileURLToPath(import.meta.url)), 'fonts');

export function resvgOptions(widthPx: number): ResvgRenderOptions {
  return {
    fitTo: { mode: 'width', value: widthPx },
    font: {
      loadSystemFonts: false,
      fontFiles: [join(fontDir, 'IBMPlexSans-Regular.ttf'), join(fontDir, 'IBMPlexSans-Bold.ttf')],
      defaultFontFamily: 'IBM Plex Sans',
    },
  };
}

export const MAX_PNG_PIXELS = 4_000_000;

/** PNG at the given width (the scene's own width, 1x), scaled down to fit MAX_PNG_PIXELS. Renders off the main thread. */
export async function svgToPng(svg: string, widthPx: number, heightPx?: number): Promise<Buffer> {
  let width = widthPx;
  if (heightPx && widthPx * heightPx > MAX_PNG_PIXELS) width = Math.floor(Math.sqrt((MAX_PNG_PIXELS * widthPx) / heightPx));
  return (await renderAsync(svg, resvgOptions(width))).asPng();
}
