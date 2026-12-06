import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { ChessReplay } from './app/app';
import './style.css';

const root = document.getElementById('root');
if (!root) throw new Error('ChessReplay root is missing');

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <ChessReplay />
    </BrowserRouter>
  </StrictMode>,
);
