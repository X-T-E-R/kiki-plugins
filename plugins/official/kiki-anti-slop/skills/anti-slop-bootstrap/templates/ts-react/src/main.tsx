import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';

export function mountApp(container: HTMLElement): void {
  createRoot(container).render(
    <StrictMode>
      <App firstName="Kiki" lastName="Workspace" />
    </StrictMode>,
  );
}
