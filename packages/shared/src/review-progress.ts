/** Optional on legacy reviewer checkpoints; absent evidence never proves no progress. */
export interface ReviewProgressBasis {
  version: 1;
  sourceTree: string | null;
  contextHash: string | null;
  authorStartSeq: number;
  evidenceThroughSeq: number;
}

/** A stop is an inspectable decision, never a review verdict or successful validation. */
export interface ReviewNoProgress {
  reason: "review_changes" | "tests_failed";
  round: number;
  checkpointId: string;
  reviewEventId: string;
  testEventId: string | null;
  sourceTree: string;
  authorStartSeq: number;
  authorEndSeq: number;
}

export type ReviewStopSummary = Pick<ReviewNoProgress, "reason" | "round" | "checkpointId" | "reviewEventId" | "testEventId"> & { eventId: string };
