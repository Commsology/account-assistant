/** The IBM key and the model key of one chat on the laptop. They come from the app's own configuration, never from a request. */
export interface RequestKeys {
  /** The user's own key: who is asking. */
  ibm: string;
  /** The read-only key the tools use (issue 218). Required: there is no fallback to `ibm`. */
  ibmRead: string;
  model?: string;
}
