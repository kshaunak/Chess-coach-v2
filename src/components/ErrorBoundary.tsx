import { Component, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches render errors anywhere below it instead of leaving Shaunak with a
 * blank white screen. Offers the two recoveries that actually help: reload,
 * or wipe local data (IndexedDB + localStorage) and reload. Cloud data is
 * untouched by the wipe: games and analyses live in Supabase, and the small
 * collections (settings, plans, notes, puzzles, snapshots, progress) live
 * in Firestore.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string }): void {
    console.error('[ChessCoach] Render crash caught by ErrorBoundary:', error, info.componentStack);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  private handleClearLocalData = (): void => {
    try {
      window.localStorage.clear();
    } catch {
      // Ignore storage errors during recovery.
    }
    try {
      const req = window.indexedDB.deleteDatabase('chess_coach_db');
      req.onerror = () => window.location.reload();
      req.onsuccess = () => window.location.reload();
      req.onblocked = () => window.location.reload();
    } catch {
      window.location.reload();
    }
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="min-h-screen bg-[#F6F6F4] text-[#14171A] flex items-center justify-center px-4 py-10">
        <div className="max-w-md w-full bg-white border border-[#E5E5E0] rounded-xl p-6 space-y-4">
          <h1 className="text-lg font-bold">Chess Coach hit a problem</h1>
          <p className="text-sm text-[#5C6470] leading-relaxed">
            The app crashed while rendering. Your games and analyses are still saved locally — try
            reloading first. If the crash keeps happening, clearing local data usually fixes it
            (your cloud-synced data is not affected — games and analyses live in Supabase,
            settings and progress in Firestore).
          </p>
          <p className="text-xs font-mono text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2 break-words">
            {error.message || 'Unknown render error'}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={this.handleReload}
              className="px-4 py-2 text-sm font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
            >
              Reload app
            </button>
            <button
              type="button"
              onClick={this.handleClearLocalData}
              className="px-4 py-2 text-sm font-semibold bg-white text-[#991B1B] border border-[#FECACA] rounded-lg hover:bg-[#FEF2F2] cursor-pointer"
            >
              Clear local data &amp; reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}
