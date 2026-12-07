import { Link, NavLink, Outlet, Route, Routes, useParams } from 'react-router';
import { Dashboard } from '../features/dashboard/dashboard';
import { Games } from '../features/games/games';
import { GameDetails } from '../features/games/game-details';
import { TrainingHistory } from '../features/training/progress';
import { Training } from '../features/training/training';
import { PlayerProvider, usePlayer } from './player';
import { Empty } from './ui';

function Layout() {
  const { username } = usePlayer();
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true">
            ♞
          </span>
          <span>
            Chess<span>Replay</span>
          </span>
        </Link>
        <nav aria-label="Main navigation">
          <NavLink end to="/">
            <span aria-hidden="true">▥</span>Dashboard
          </NavLink>
          <NavLink to="/games">
            <span aria-hidden="true">▤</span>Games
          </NavLink>
          <NavLink to="/training">
            <span aria-hidden="true">♘</span>Training
          </NavLink>
        </nav>
        <Link to="/" className="profile" aria-label="Change Chess.com player">
          <span className="avatar" aria-hidden="true">
            {username ? username.slice(0, 1).toUpperCase() : '♙'}
          </span>
          <span>
            <strong>{username || 'Choose a player'}</strong>
            <small>Chess.com profile</small>
          </span>
          <span aria-hidden="true">↗</span>
        </Link>
      </aside>
      <main id="main" className="content">
        <Outlet />
      </main>
    </div>
  );
}

function DetailsRoute() {
  const { id } = useParams();
  return id ? <GameDetails key={id} id={id} /> : null;
}

export function App() {
  const { username } = usePlayer();
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="games" element={<Games key={username} username={username} />} />
        <Route path="games/:id" element={<DetailsRoute />} />
        <Route path="training" element={<Training key={username} username={username} />} />
        <Route path="training/history" element={<TrainingHistory username={username} />} />
        <Route
          path="*"
          element={
            <Empty title="Page not found">
              <Link to="/">Back to dashboard</Link>
            </Empty>
          }
        />
      </Route>
    </Routes>
  );
}

export function ChessReplay() {
  return (
    <PlayerProvider>
      <App />
    </PlayerProvider>
  );
}
