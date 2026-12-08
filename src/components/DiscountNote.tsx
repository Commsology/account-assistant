import { useEffect, useState } from 'react';
import { getDiscountNote } from '../api/client';

/**
 * The account's expected bill for a deployment's list price (issue 290). The laptop app answers it only for a user whose
 * own key can read the account's billing; otherwise, and on any failure, nothing is shown and the price keeps its
 * "your account may have a discount" label.
 */
export default function DiscountNote({ deploymentId }: { deploymentId: string }) {
  const [text, setText] = useState<string | undefined>();
  useEffect(() => {
    let live = true;
    setText(undefined);
    void getDiscountNote(deploymentId).then((t) => live && setText(t));
    return () => {
      live = false;
    };
  }, [deploymentId]);
  return text ? <p className="discount-note">{text}</p> : null;
}
