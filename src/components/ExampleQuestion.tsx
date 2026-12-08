import { ClickableTile } from '@carbon/react';

type Props = {
  question: string;
  /** Called with the question when the tile is clicked, or pressed with Enter or Space. */
  onPick: (question: string) => void;
};

/** An example question as a Carbon clickable tile. It acts as a button, because it runs an action and goes to no address. */
export default function ExampleQuestion({ question, onPick }: Props) {
  return (
    <ClickableTile role="button" className="example-question" onClick={() => onPick(question)}>
      {question}
    </ClickableTile>
  );
}
