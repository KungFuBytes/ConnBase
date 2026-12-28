import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App from './App';

window.addEventListener('error', event => {
  if (event instanceof ErrorEvent) window.nexusApi?.diagnostics.renderer('script_error');
});
window.addEventListener('unhandledrejection', () => window.nexusApi?.diagnostics.renderer('unhandled_rejection'));

ReactDOM.createRoot(document.getElementById('root')!, {
  onUncaughtError(error) {
    window.nexusApi?.diagnostics.renderer('render_error');
    console.error(error);
  },
}).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
