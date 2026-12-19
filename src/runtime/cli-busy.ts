export type CliBusyErrorDetail = {
  error: 'busy';
  provider: string;
  globalActive: number;
  globalLimit: number;
};

export class CliBusyError extends Error {
  readonly detail: CliBusyErrorDetail;

  constructor(detail: CliBusyErrorDetail) {
    super(
      detail.globalLimit === -1
        ? `Runner is busy (queued work pending for ${detail.provider})`
        : `Runner is busy (${detail.globalActive}/${detail.globalLimit} for ${detail.provider})`,
    );
    this.name = 'CliBusyError';
    this.detail = detail;
  }
}
