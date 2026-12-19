import { createRoot } from 'react-dom/client';
import './styles.css';
import './perps.css';
import './predictions.css';
import { App } from './App';
import { RouterProvider } from './lib/router';
import { WalletProvider } from './lib/store';

createRoot(document.getElementById('root')!).render(
  <RouterProvider>
    <WalletProvider>
      <App />
    </WalletProvider>
  </RouterProvider>,
);

declare const __WATCH_UI__: boolean;

// Watch builds only. Read the local extension package without a dev server or extra permissions.
if (typeof __WATCH_UI__ !== 'undefined' && __WATCH_UI__) {
  const revision = document.querySelector<HTMLMetaElement>('meta[name="wallet-revision"]')?.content;
  const checkBuild = async () => {
    try {
      const response = await fetch('ui-revision.txt', { cache: 'no-store' });
      const next = response.ok && (await response.text());
      if (next && next !== revision) {
        location.reload();
        return;
      }
    } catch {
      // The output directory may be temporarily missing when restarting watch mode.
    }
    setTimeout(checkBuild, 1000);
  };
  if (revision) setTimeout(checkBuild, 1000);
}
