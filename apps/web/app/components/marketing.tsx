import Link from 'next/link';
import { FooterAccountLinks } from './plan-cta';
import { SiteHeader } from './site-header';
import { HOME_FAQ, SITE, USE_CASES, type Faq } from '../lib/site';
import { AiHeroDemo } from './ai-hero';
import { Icon, Logo, type IconName } from './icons';
import {
  decimal,
  planBonus,
  planLength,
  PLANS_BY_CURRENCY,
  type Currency,
} from '../lib/pricing';
import { Pricing } from './pricing';
import { Story } from './story';
import './ai-home.css';

/** Structured data for search engines. */
export function JsonLd({ data }: { data: object }) {
  return (
    <script
      type="application/ld+json"
      // Escapes `<` so content can never close the script element.
      dangerouslySetInnerHTML={{
        __html: JSON.stringify(data).replace(/</g, '\\u003c'),
      }}
    />
  );
}

export const appSchema = {
  '@context': 'https://schema.org',
  '@type': 'WebApplication',
  name: SITE.name,
  url: SITE.url,
  description: SITE.description,
  applicationCategory: 'BusinessApplication',
  operatingSystem: 'Any (web browser)',
  browserRequirements: 'Requires JavaScript and a modern browser.',
  offers: [
    {
      '@type': 'Offer',
      name: 'Free plan, with a trial of 30 minutes of active use',
      price: '0',
      priceCurrency: 'USD',
    },
    // Dollars worldwide; rupees for buyers in India.
    ...(['USD', 'INR'] as Currency[]).flatMap((currency) =>
      PLANS_BY_CURRENCY[currency].map((plan) => ({
        '@type': 'Offer',
        name: `CanvaRoom Premium, ${planLength(plan)}${planBonus(plan) ? ` (${planBonus(plan)})` : ''}${currency === 'INR' ? ', India' : ''}`,
        price: decimal(plan.amount),
        priceCurrency: currency,
        ...(currency === 'INR'
          ? { eligibleRegion: { '@type': 'Country', name: 'IN' } }
          : {}),
        priceSpecification: {
          '@type': 'UnitPriceSpecification',
          price: decimal(plan.amount),
          priceCurrency: currency,
          referenceQuantity: {
            '@type': 'QuantitativeValue',
            value: plan.months,
            unitCode: 'MON',
          },
        },
      })),
    ),
  ],
  featureList: [
    'Connects to AI assistants such as Claude through MCP',
    'AI-drawn flowcharts, mind maps and revision boards, editable live',
    'Real-time collaborative drawing',
    'Built-in voice and chat',
    'Multiple pages per board',
    'Zoom from 10% to 800%',
    'Sticky notes, shapes, arrows, text, and images',
    'Templates for brainstorms, retros, kanban, and flowcharts',
    'Export to PNG, SVG, and PDF',
  ],
};

export const faqSchema = (faq: Faq[]) => ({
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: faq.map(({ q, a }) => ({
    '@type': 'Question',
    name: q,
    acceptedAnswer: { '@type': 'Answer', text: a },
  })),
});

function FaqList({ faq }: { faq: Faq[] }) {
  return (
    <div className="mk-faq">
      {faq.map(({ q, a }) => (
        <details key={q}>
          <summary>{q}</summary>
          <p>{a}</p>
        </details>
      ))}
    </div>
  );
}

export function MarketingFooter() {
  return (
    <footer className="mk-footer">
      <div className="mk-footer-brand">
        <Link href="/" className="mk-brand">
          <Logo size={24} /> {SITE.name}
        </Link>
        <p>
          The whiteboard your AI can draw on, with live ink, voice and chat.
          Free to start.
        </p>
      </div>
      <nav aria-label="Use cases">
        <h2>Use CanvaRoom as a</h2>
        <ul>
          {USE_CASES.map((useCase) => (
            <li key={useCase.slug}>
              <Link href={`/${useCase.slug}`}>{useCase.label}</Link>
            </li>
          ))}
        </ul>
      </nav>
      <nav aria-label="Get started">
        <h2>Get started</h2>
        <ul>
          <FooterAccountLinks />
          <li>
            <a href="/#pricing">Pricing</a>
          </li>
        </ul>
      </nav>
      <nav aria-label="Company">
        <h2>Company</h2>
        <ul>
          <li>
            <Link href="/about">About us</Link>
          </li>
          <li>
            <Link href="/contact">Contact us</Link>
          </li>
          <li>
            <Link href="/status">Status</Link>
          </li>
          <li>
            <Link href="/contact#feedback">Send feedback</Link>
          </li>
        </ul>
      </nav>
      <p className="mk-copyright">
        © {new Date().getFullYear()} {SITE.name}
      </p>
    </footer>
  );
}

const STEPS: { title: string; body: string; chip: string }[] = [
  {
    title: 'Connect once',
    body: 'Open a board, press Connect AI and copy your link. Add it to Claude or another AI app that supports MCP connectors, sign in to CanvaRoom and press Allow.',
    chip: 'Settings → Connectors → Add',
  },
  {
    title: 'Ask your AI',
    body: 'Ask in plain words. Your assistant reads your boards and draws on them: sticky notes, text, shapes and tidy flowcharts that fit their labels.',
    chip: '“Mind map chapter 4 on my board”',
  },
  {
    title: 'Edit together, live',
    body: 'Everything it adds appears for everyone on the board at once. Move it, redraw it, talk it through on voice, and undo anything you don’t want.',
    chip: 'Live for the whole class',
  },
];

type Use = { icon: IconName; title: string; prompt: string };
const AUDIENCES: {
  title: string;
  icon: IconName;
  lede: string;
  uses: Use[];
}[] = [
  {
    title: 'For students',
    icon: 'pen',
    lede: 'Turn notes into something you can revise from, then work through it with your study group.',
    uses: [
      {
        icon: 'layers',
        title: 'Revision mind maps',
        prompt:
          'Make a mind map of the causes of World War I on my History board.',
      },
      {
        icon: 'sticky',
        title: 'Quizzes from your notes',
        prompt:
          'Read my Biology board and add ten quiz questions as sticky notes.',
      },
      {
        icon: 'text',
        title: 'Essay outlines',
        prompt:
          'Outline my essay on climate policy: intro, three arguments, conclusion.',
      },
    ],
  },
  {
    title: 'For teachers',
    icon: 'users',
    lede: 'Prepare in minutes, then teach from a board your class can see and add to.',
    uses: [
      {
        icon: 'pages',
        title: 'Lesson plans',
        prompt:
          'Plan a 40-minute lesson on fractions as a timeline on a new board.',
      },
      {
        icon: 'grid',
        title: 'Worksheets and activities',
        prompt:
          'Add a sticky note for each learning objective, with one task under each.',
      },
      {
        icon: 'arrow',
        title: 'Class diagrams',
        prompt:
          'Draw a flowchart of photosynthesis my class can label together.',
      },
    ],
  },
];

const FEATURES: {
  icon: IconName;
  title: string;
  body: string;
  premium?: boolean;
}[] = [
  {
    icon: 'pen',
    title: 'Live ink and cursors',
    body: 'Strokes reach everyone as you draw, with a name on every cursor.',
  },
  {
    icon: 'mic',
    title: 'Voice and chat',
    body: 'A voice room and chat on every board, no meeting app needed.',
  },
  {
    icon: 'library',
    title: 'Teaching library',
    body: 'Formulas, tables, the periodic table and diagrams, ready to drop in.',
  },
  {
    icon: 'pages',
    title: 'Pages and templates',
    body: 'A page per topic or exercise, and templates to start fast.',
  },
  {
    icon: 'record',
    title: 'Session recording',
    body: 'Record a lesson with its voice, up to 4K, to share afterwards.',
    premium: true,
  },
  {
    icon: 'download',
    title: 'Export',
    body: 'Hand out any page as a PNG, SVG or PDF.',
    premium: true,
  },
];

/** Connecting an assistant, in three steps. */
function HowItWorks() {
  return (
    <section className="mk-section" id="how" aria-labelledby="how-heading">
      <p className="st-eyebrow aw-eyebrow-ai">How it works</p>
      <h2 id="how-heading">
        Connect once. Ask for anything. Edit it together.
      </h2>
      <p className="mk-lede">
        CanvaRoom connects to the AI assistant you already use through MCP, the
        open standard AI apps use to work with other apps. No new AI to learn,
        and no copy and paste between windows.
      </p>
      <ol className="aw-steps">
        {STEPS.map((step, index) => (
          <li key={step.title} className="aw-step">
            <span className="aw-step-num">{index + 1}</span>
            <h3>{step.title}</h3>
            <p>{step.body}</p>
            <span className="aw-chip">{step.chip}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** What students and teachers ask for. */
function Prompts() {
  return (
    <section className="mk-section" id="ai" aria-labelledby="ai-heading">
      <p className="st-eyebrow aw-eyebrow-ai">What will you ask for?</p>
      <h2 id="ai-heading">From a prompt to a board your class can use.</h2>
      <div className="aw-prompts">
        {AUDIENCES.map((audience) => (
          <article key={audience.title} className="aw-audience">
            <h3>
              <Icon name={audience.icon} size={20} />
              {audience.title}
            </h3>
            <p>{audience.lede}</p>
            <ul className="aw-uses">
              {audience.uses.map((use) => (
                <li key={use.title} className="aw-use">
                  <span className="aw-use-icon">
                    <Icon name={use.icon} size={18} />
                  </span>
                  <strong>{use.title}</strong>
                  <q>{use.prompt}</q>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
      {/*
        Testimonials: add real quotes here once students or teachers have
        agreed to be quoted (name, role, and school only with permission).
        Don't add made-up quotes, users, logos or numbers.
      */}
    </section>
  );
}

/** The real-time whiteboard the AI draws on. */
function Foundation() {
  return (
    <section
      className="mk-section"
      id="foundation"
      aria-labelledby="foundation-heading"
    >
      <p className="st-eyebrow">Built for people, too</p>
      <h2 id="foundation-heading">A real-time whiteboard underneath it all.</h2>
      <p className="mk-lede">
        What your AI draws lands on a full collaborative whiteboard, so the
        class can take it from there.
      </p>
      <div className="aw-features">
        {FEATURES.map((feature) => (
          <div key={feature.title} className="aw-feature">
            <span className="aw-feature-icon">
              <Icon name={feature.icon} size={20} />
            </span>
            <h3>
              {feature.title}
              {feature.premium && <span className="aw-tag">Premium</span>}
            </h3>
            <p>{feature.body}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Privacy and control, in plain words. */
function Control() {
  return (
    <section className="mk-section" aria-labelledby="control-heading">
      <div className="aw-control">
        <div>
          <p className="st-eyebrow">You stay in control</p>
          <h2 id="control-heading">Your boards, your assistant, your call.</h2>
          <p className="mk-lede">
            You decide what your AI can do, and you can change your mind at any
            time.
          </p>
        </div>
        <ul className="aw-checks">
          <li>
            <Icon name="check" size={16} />
            <span>
              <strong>Read only, or read and edit.</strong> Choose when you
              connect.
            </span>
          </li>
          <li>
            <Icon name="check" size={16} />
            <span>
              <strong>Only your boards.</strong> It sees the boards you are a
              member of, never your password or payments.
            </span>
          </li>
          <li>
            <Icon name="check" size={16} />
            <span>
              <strong>Disconnect any time</strong> from your profile, in one
              click.
            </span>
          </li>
          <li>
            <Icon name="check" size={16} />
            <span>
              <strong>Free on every plan.</strong> Your AI app’s own plan
              applies on its side.
            </span>
          </li>
        </ul>
      </div>
    </section>
  );
}

/** Crawlable detail below the sign-in screen on the home page. */
export function HomeContent({ currency }: { currency: Currency }) {
  return (
    <div className="mk mk-home">
      <HowItWorks />
      <Prompts />
      <Foundation />
      <Control />
      <Story />
      <Pricing currency={currency} />

      <section
        className="mk-uses"
        id="use-cases"
        aria-labelledby="uses-heading"
      >
        <h2 id="uses-heading">One board, many rooms:</h2>
        <ul>
          {USE_CASES.map((useCase) => (
            <li key={useCase.slug}>
              <Link href={`/${useCase.slug}`}>
                {useCase.label}
                <span aria-hidden="true">↗</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <section className="mk-qa" id="faq" aria-labelledby="faq-heading">
        <div className="mk-qa-head">
          <p className="st-eyebrow">Questions</p>
          <h2 id="faq-heading">Frequently asked questions</h2>
          <p>
            Still deciding? Open a scratch board from the top of this page — no
            account needed.
          </p>
        </div>
        <FaqList faq={HOME_FAQ} />
      </section>
      <MarketingFooter />
    </div>
  );
}

/** A landing page for one way of using the board. */
export function UseCaseView({ slug }: { slug: string }) {
  const useCase = USE_CASES.find((item) => item.slug === slug)!;
  const others = USE_CASES.filter((item) => item.slug !== slug);
  return (
    <div className="mk mk-page">
      <SiteHeader />

      <main>
        <section className="mk-hero">
          <p className="kicker">{useCase.kicker}</p>
          <h1>{useCase.heading}</h1>
          <p className="mk-lede">{useCase.intro}</p>
          <div className="mk-cta">
            <Link href="/signup" className="button primary">
              Create a free board
            </Link>
            <Link href="/" className="button ghost">
              Try a scratch board
            </Link>
          </div>
        </section>

        {slug === 'ai-whiteboard' && (
          <section className="mk-section aw-page-demo">
            <AiHeroDemo />
          </section>
        )}

        <section className="mk-section" aria-labelledby="what-heading">
          <h2 id="what-heading">What you can do</h2>
          <div className="mk-grid mk-grid-2">
            {useCase.sections.map((section) => (
              <article key={section.title} className="mk-card">
                <h3>{section.title}</h3>
                <p>{section.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="mk-section" id="how" aria-labelledby="how-heading">
          <h2 id="how-heading">How it works</h2>
          <ol className="mk-steps">
            {useCase.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </section>

        <section className="mk-section" aria-labelledby="faq-heading">
          <h2 id="faq-heading">Questions</h2>
          <FaqList faq={useCase.faq} />
        </section>

        <section className="mk-section" aria-labelledby="more-heading">
          <h2 id="more-heading">More ways to use CanvaRoom</h2>
          <div className="mk-grid">
            {others.map((item) => (
              <Link
                key={item.slug}
                href={`/${item.slug}`}
                className="mk-card mk-link-card"
              >
                <h3>{item.label}</h3>
                <p>{item.description}</p>
              </Link>
            ))}
          </div>
        </section>
      </main>
      <MarketingFooter />
    </div>
  );
}
