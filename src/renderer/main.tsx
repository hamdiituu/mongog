import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { ErrorBoundary } from './components/Common/ErrorBoundary.js';
import { installSelectAll } from './select-all.js';
import './global.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root');
installSelectAll();
createRoot(container).render(
  <React.StrictMode>
    <ErrorBoundary area="window" onReload={() => window.location.reload()}><App /></ErrorBoundary>
  </React.StrictMode>,
);
