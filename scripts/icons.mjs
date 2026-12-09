// Generates the extension's PNG icons from the Kairos Wallet SVG mark using Playwright Chromium.
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const KAIROS_MARK_SVG = (size, pad = 0) => {
  const inner = size - pad * 2;
  const rx = (28 / 128) * inner;
  const scale = (0.047 / 128) * inner;
  const tx = pad + (26 / 128) * inner;
  const ty = pad + (18 / 128) * inner;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><defs><linearGradient id="kw" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1966"><stop offset="0" stop-color="#807DFE"/><stop offset="1" stop-color="#B6B5F1"/></linearGradient></defs><rect x="${pad}" y="${pad}" width="${inner}" height="${inner}" rx="${rx}" fill="#0B0B11"/><g transform="translate(${tx} ${ty}) scale(${scale})"><path d="M9.12 1471.39 L263.19 1141.41 A46.80 46.80 0 0 0 272.12 1121.42 L339.43 759.45 A46.80 46.80 0 0 1 360.72 728.27 L1520.69 6.64 A46.80 46.80 0 0 1 1589.51 62.05 L1500.38 312.86 A46.80 46.80 0 0 1 1478.51 338.37 L555.16 836.86 A46.80 46.80 0 0 0 531.93 866.95 L426.57 1298.87 A46.80 46.80 0 0 1 411.89 1323.03 L114.07 1583.08 A46.80 46.80 0 0 1 46.29 1576.48 L9.20 1528.59 A46.80 46.80 0 0 1 9.12 1471.39Z" fill="url(#kw)"/><path d="M652.35 892.15 L1361.05 513.92 A46.80 46.80 0 0 1 1427.14 571.01 L1355.10 771.78 A46.80 46.80 0 0 1 1326.08 800.29 L679.18 1019.62 A46.80 46.80 0 0 1 618.69 964.18 L628.93 922.32 A46.80 46.80 0 0 1 652.35 892.15Z" fill="url(#kw)"/><path d="M595.00 1148.59 L1214.66 948.29 A46.80 46.80 0 0 1 1270.47 1014.61 L1186.85 1173.54 A46.80 46.80 0 0 1 1152.32 1198.04 L607.98 1279.00 A46.80 46.80 0 0 1 555.29 1223.12 L563.58 1183.53 A46.80 46.80 0 0 1 595.00 1148.59Z" fill="url(#kw)"/><path d="M503.04 1387.88 L972.86 1340.01 A46.80 46.80 0 0 1 1012.21 1418.08 L881.35 1561.76 A46.80 46.80 0 0 1 834.02 1575.28 L495.05 1479.47 A46.80 46.80 0 0 1 503.04 1387.88Z" fill="url(#kw)"/><path d="M277.34 1569.16 L306.07 1545.04 A46.80 46.80 0 0 1 352.53 1537.05 L648.00 1647.40 A46.80 46.80 0 0 1 658.21 1729.76 L531.02 1817.56 A46.80 46.80 0 0 1 473.45 1814.12 L276.44 1640.08 A46.80 46.80 0 0 1 277.34 1569.16Z" fill="url(#kw)"/><path d="M289.96 1792.15 L363.42 1851.46 A46.80 46.80 0 0 1 365.96 1922.08 L331.74 1954.02 A46.80 46.80 0 0 1 256.81 1938.30 L217.57 1847.05 A46.80 46.80 0 0 1 289.96 1792.15Z" fill="url(#kw)"/></g></svg>`;
};

mkdirSync('public/icons', { recursive: true });
mkdirSync('store', { recursive: true });

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const [path, size, pad] of [
    ['public/icons/16.png', 16, 0],
    ['public/icons/32.png', 32, 0],
    ['public/icons/48.png', 48, 0],
    ['public/icons/128.png', 128, 0],
    ['store/icon-128.png', 128, 16],
  ]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style>${KAIROS_MARK_SVG(size, pad)}`,
    );
    await page.screenshot({ path, omitBackground: true });
  }
} finally {
  await browser.close();
}
console.log('Kairos icons written');
