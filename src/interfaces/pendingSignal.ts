export interface PendingSignal {
  promise: Promise<void>;
  resolve: () => void;
}
