import { AI_HERO_SVG, AI_HERO_VIEWBOX } from './ai-hero-art';
import { Logo } from './icons';
import './ai-home.css';

/**
 * The hero's picture: a prompt to an AI assistant and the board it made.
 * The board is the MCP connector's real output for that prompt, drawn by
 * the board's own renderer (see scripts/build-ai-hero.mts), and it draws
 * itself in piece by piece. Server-rendered, so it ships no JavaScript.
 */
export function AiHeroDemo() {
  return (
    <figure className="aih">
      <div className="aih-chat" aria-hidden="true">
        <p className="aih-who">You, to your AI assistant</p>
        <p className="aih-prompt">
          Make a revision board on the water cycle in my Science board.
        </p>
        <p className="aih-reply">
          <span className="aih-spark">✦</span>
          <span>
            Done. I added a flowchart and four sticky notes to{' '}
            <strong>Science revision</strong>.
          </span>
        </p>
      </div>
      <div className="aih-board">
        <div className="aih-bar" aria-hidden="true">
          <Logo size={18} />
          <span>Science revision</span>
          <span className="aih-live">
            <span className="aih-dot" /> Live
          </span>
        </div>
        <svg
          viewBox={AI_HERO_VIEWBOX}
          role="img"
          aria-label="A board titled The water cycle: a flowchart from evaporation to condensation, precipitation and collection, and four revision sticky notes."
          dangerouslySetInnerHTML={{ __html: AI_HERO_SVG }}
        />
      </div>
      <figcaption className="visually-hidden">
        An AI assistant, asked for a water-cycle revision board, draws a
        flowchart and sticky notes on a CanvaRoom board.
      </figcaption>
    </figure>
  );
}
