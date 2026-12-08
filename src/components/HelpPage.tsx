import { Accordion, AccordionItem, Column, Grid, Tag } from '@carbon/react';
import ExampleQuestion from './ExampleQuestion';
import PageHeading from './PageHeading';
import { EXAMPLE_QUESTIONS } from './examples';

type Props = {
  /** Called with the question the person clicked. The question is not sent. */
  onPick: (question: string) => void;
};

export default function HelpPage({ onPick }: Props) {
  return (
    <section className="page help" aria-label="Help">
      <PageHeading title="How to use Account Assistant" />

      <Grid fullWidth className="page__grid">
        <Column sm={4} md={8} lg={12}>
        <Accordion className="help__sections" size="lg">
        <AccordionItem title={<h2>What it can do</h2>} open>
          <ul>
            <li><strong>Answer questions</strong> about your IBM Cloud account, such as what you have and where it is.</li>
            <li><strong>Audit</strong> the account and give you a report to download.</li>
            <li><strong>Tidy up</strong> by finding things that look unused, and removing them if you approve.</li>
            <li><strong>Build</strong> new resources, and write down what was built.</li>
          </ul>
        </AccordionItem>

        <AccordionItem title={<h2>Questions to try</h2>}>
          <p>Click one. It goes into the box, so you can change it before you send it.</p>
          <div className="help__examples">
            {EXAMPLE_QUESTIONS.map((q) => (
              <ExampleQuestion key={q} question={q} onPick={onPick} />
            ))}
          </div>
        </AccordionItem>

        <AccordionItem title={<h2>The models</h2>}>
          <p>Three models can do the thinking. You choose one for each task. To use another, press its Use button at the top of the page. That starts a new task, and each task keeps the model it started with.</p>
          <ul>
            <li><Tag type="blue">Claude</Tag> from Anthropic. It comes in three sizes: Sonnet 5.5 (the default), Opus 5.5 (the most capable and about twice the price) and Haiku 5.5 (the cheapest). The one answering is named at the top of the page and next to the cost. To change it, press its Use button; that starts a new task.</li>
            <li><Tag type="blue">OpenRouter</Tag> gives access to many other models.</li>
            <li><Tag type="blue">Bob</Tag> from IBM.</li>
          </ul>
          <p>Each one uses your own key for that model. The app reads your keys from your .env file or environment on this laptop. They are never held in the page.</p>
          <p>Install from the project's GitHub release with gh and npm, and update later with <code>aa update</code>. Set <code>IC_API_KEY</code> (your own key, used only when you approve a change), <code>IC_API_KEY_READ</code> (a read-only key for every command the agent writes; <code>aa doctor</code> shows how to make it) and a model key (<code>ANTHROPIC_API_KEY</code>, <code>OPENROUTER_API_KEY</code> or <code>BOB_API_KEY</code>) in your environment, or in a .env file you name with <code>aa --env-file</code>. Run <code>aa doctor</code> to see which tools and keys are missing, by name only.</p>
        </AccordionItem>

        <AccordionItem title={<h2>Approvals</h2>}>
          <p>Nothing in your account changes until you approve the card the app shows you. Every change, including a delete, needs your approval. The card says what the app will do, and shows the command's output when it has run.</p>
        </AccordionItem>

        <AccordionItem title={<h2>Your own IBM rights</h2>}>
          <p>The app acts only with your own IBM Cloud API key, which it reads from your environment. It can see and change only what you can see and change. If you cannot do something in IBM Cloud, the app cannot do it for you.</p>
        </AccordionItem>
        </Accordion>
        </Column>
      </Grid>
    </section>
  );
}
