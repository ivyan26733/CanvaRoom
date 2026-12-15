'use client';

import { useEffect, useState } from 'react';
import { Icon } from './icons';
import './connect.css';

type AppId = 'claude' | 'claude-code' | 'chatgpt' | 'other';

const APPS: { id: AppId; label: string }[] = [
  { id: 'claude', label: 'Claude' },
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'other', label: 'Cursor & others' },
];

export const EXAMPLE_PROMPTS = [
  'Summarise my Biology revision board in 5 bullet points.',
  'Turn these notes into a mind map on my board.',
  'Make a 10-question quiz from the sticky notes on my History board.',
  'Add a sticky note for each chapter of my syllabus.',
  'Draw a flowchart of photosynthesis on a new board.',
  'Which ideas on our brainstorm board come up more than once?',
];

/** Copies text, then shows a tick for a moment. */
export function CopyButton({
  text,
  label = 'Copy',
  className = 'button ghost small',
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className={className}
      aria-label={label ? undefined : copied ? 'Copied' : 'Copy'}
      title={label ? undefined : 'Copy'}
      onClick={() =>
        void navigator.clipboard
          ?.writeText(text)
          .then(() => setCopied(true))
          .catch(() => undefined)
      }
    >
      <Icon name={copied ? 'check' : 'copy'} size={15} />
      {label && (copied ? 'Copied' : label)}
    </button>
  );
}

function Steps({ app, url }: { app: AppId; url: string }) {
  switch (app) {
    case 'claude':
      return (
        <ol className="connect-steps">
          <li>
            In Claude (website or app), open <b>Settings → Connectors</b> and
            choose <b>Add custom connector</b>.
          </li>
          <li>
            Name it <b>CanvaRoom</b>, paste the link above, and press <b>Add</b>
            .
          </li>
          <li>
            Press <b>Connect</b>. CanvaRoom opens: sign in and press{' '}
            <b>Allow</b>. That’s it — ask Claude about your boards.
          </li>
        </ol>
      );
    case 'chatgpt':
      return (
        <ol className="connect-steps">
          <li>
            In ChatGPT, open <b>Settings → Apps &amp; Connectors</b>. If you
            don’t see a way to add your own, turn on <b>Developer mode</b> under{' '}
            <b>Advanced settings</b>.
          </li>
          <li>
            Choose <b>Create</b>, name it <b>CanvaRoom</b>, paste the link above
            and pick <b>OAuth</b> for sign-in.
          </li>
          <li>
            Sign in to CanvaRoom when asked and press <b>Allow</b>.
          </li>
        </ol>
      );
    case 'claude-code':
      return (
        <>
          <ol className="connect-steps">
            <li>Run this once in your terminal:</li>
          </ol>
          <div className="connect-code">
            <code>{`claude mcp add --transport http canvaroom ${url}`}</code>
            <CopyButton
              text={`claude mcp add --transport http canvaroom ${url}`}
            />
          </div>
          <ol className="connect-steps" start={2}>
            <li>
              In Claude Code, type <b>/mcp</b>, pick <b>canvaroom</b> and sign
              in.
            </li>
          </ol>
        </>
      );
    case 'other': {
      const config = JSON.stringify(
        { mcpServers: { canvaroom: { url } } },
        null,
        2,
      );
      return (
        <>
          <ol className="connect-steps">
            <li>
              Any app that supports <b>MCP</b> (Cursor, Windsurf, VS Code and
              more) can connect. In Cursor, add this to{' '}
              <b>~/.cursor/mcp.json</b>:
            </li>
          </ol>
          <div className="connect-code">
            <pre>{config}</pre>
            <CopyButton text={config} />
          </div>
          <ol className="connect-steps" start={2}>
            <li>The app asks you to sign in to CanvaRoom the first time.</li>
          </ol>
        </>
      );
    }
  }
}

/**
 * How to connect Claude, ChatGPT and other AI apps to CanvaRoom, written
 * for students and teachers: one link to copy and three short steps.
 */
export function ConnectAI() {
  const [app, setApp] = useState<AppId>('claude');
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);
  const url = `${origin}/mcp`;

  return (
    <div className="connect-ai">
      <p className="connect-lede">
        Let your AI assistant read your boards, answer questions about them, and
        add notes, mind maps and diagrams for you. Everyone on the board sees
        its changes live.
      </p>

      <div className="connect-url">
        <span className="connect-url-label">
          Your CanvaRoom link for AI apps
        </span>
        <div className="connect-url-row">
          <code>{origin ? url : '…'}</code>
          <CopyButton
            text={url}
            label="Copy link"
            className="button primary small"
          />
        </div>
      </div>

      <div className="segmented wide connect-tabs">
        {APPS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={app === item.id}
            onClick={() => setApp(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <Steps app={app} url={url} />

      <div className="connect-prompts">
        <h3>
          <Icon name="sparkle" size={16} /> Things to try
        </h3>
        <ul>
          {EXAMPLE_PROMPTS.map((prompt) => (
            <li key={prompt}>
              <span>“{prompt}”</span>
              <CopyButton text={prompt} label="" className="icon-button" />
            </li>
          ))}
        </ul>
      </div>

      <p className="connect-foot">
        <Icon name="lock" size={14} /> You choose whether it can edit or only
        read, and it only sees boards you’re a member of. Disconnect any time
        from your <a href="/profile#connected-apps">profile</a>.
      </p>
    </div>
  );
}
