import type { ReactNode } from 'react';
import { Link } from 'react-router';

export function Notice({
  children,
  tone = 'info',
}: {
  children: ReactNode;
  tone?: 'info' | 'error' | 'success';
}) {
  return (
    <div className={`notice notice--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="card empty">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function SelectPlayer() {
  return (
    <Empty title="Choose a Chess.com player">
      <p>Import games on the dashboard to get started.</p>
      <Link className="button primary" to="/">
        Go to dashboard
      </Link>
    </Empty>
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return (
    <div className="loading" role="status">
      <span aria-hidden="true" />
      {children}
    </div>
  );
}

const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });
export function displayDate(date: string) {
  return dateFormat.format(new Date(date));
}
