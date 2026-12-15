'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Icon } from './components/icons';
import { SiteHeader } from './components/site-header';
import { useAuth } from './lib/auth';
import { BOARD_NAV } from './lib/navigation';
import { DASHBOARD } from './lib/next-url';

/**
 * The landing page, for everyone. It is rendered on the server (which is what
 * search engines see). Signed-in visitors already have their boards in the
 * header, so they get the hero alone, across the full width. It leads with
 * the AI connector: the assistant a visitor already uses, drawing on a board.
 */
export function HomeClient({
  hasSession,
  hero,
  children,
}: {
  hasSession: boolean;
  /** The server-rendered picture of an AI drawing on a board. */
  hero: React.ReactNode;
  /** Server-rendered detail shown below the landing screen. */
  children: React.ReactNode;
}) {
  return (
    <>
      <SiteHeader />
      <Landing hasSession={hasSession} hero={hero} />
      {children}
    </>
  );
}

function Landing({
  hasSession,
  hero,
}: {
  hasSession: boolean;
  hero: React.ReactNode;
}) {
  const { user } = useAuth();
  // Trust the session cookie until the client knows who this is, so members
  // never see the sign-up panel flash in.
  const member = user === undefined ? hasSession : Boolean(user && !user.guest);
  return (
    <main className={member ? 'landing landing-member' : 'landing'}>
      <section className="landing-stage aih-stage">
        <div className="landing-copy aih-copy">
          <p className="kicker">Works with Claude, ChatGPT and other AI apps</p>
          <h1>
            The whiteboard <br />
            your <em>AI</em> can draw on.
          </h1>
          <p className="aih-lede">
            Ask your AI assistant for a mind map, a flowchart or a whole
            revision board. It appears on your CanvaRoom board in seconds, then
            your class or study group edits it with you, live.
          </p>
          <div className="aih-ctas">
            {member ? (
              <Link href={DASHBOARD} className="button primary">
                Open my boards <span aria-hidden="true">→</span>
              </Link>
            ) : (
              <Link href="/signup" className="button primary">
                Start free <span aria-hidden="true">→</span>
              </Link>
            )}
            <Link href="/ai-whiteboard#how" className="button aih-ghost">
              <Icon name="sparkle" size={16} />
              Connect your AI
            </Link>
          </div>
          <p className="aih-note">
            Bring the assistant you already use. CanvaRoom has no AI of its own,
            and connecting one is free on every plan.
          </p>
        </div>
        {hero}
      </section>

      {!member && (
        <section className="landing-auth" id="get-started">
          <StartPanel />
        </section>
      )}
    </main>
  );
}

/** The panel beside the hero, for visitors who aren't signed in. */
function StartPanel() {
  const router = useRouter();
  return (
    <>
      <div className="auth-panel landing-cta">
        <p className="landing-cta-badge">Free to start · no card needed</p>
        <h2>Your first AI-drawn board in a minute</h2>
        <p className="auth-lede">
          Make a board, connect your AI with one link, and ask it to draw. Share
          the board and everyone edits together. 30 minutes of active use free,
          then a free plan.
        </p>
        <Link href="/signup" className="button primary wide auth-submit">
          Start free <span aria-hidden="true">→</span>
        </Link>
        <Link href="/login" className="button ghost wide">
          I already have an account
        </Link>
        <div className="auth-or">
          <span>or</span>
        </div>
        <button
          className="button ghost wide"
          onClick={() =>
            router.push(`/board/local-${crypto.randomUUID()}`, BOARD_NAV)
          }
        >
          <Icon name="pen" size={17} />
          Open a scratch board — no account
        </button>
      </div>
      <p className="landing-foot">
        Scratch boards live only in your browser tab. Sign in to save, share and
        connect your AI.
      </p>
    </>
  );
}
