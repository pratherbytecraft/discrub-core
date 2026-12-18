/** One link Discord was asked to sign again. `refreshed` is null when it could not. */
export interface RefreshedAttachmentUrl {
  original: string;
  refreshed: string | null;
}

/** Answer of POST /attachments/refresh-urls, in the order the links were sent. */
export interface RefreshedAttachmentUrlsResponse {
  refreshed_urls: RefreshedAttachmentUrl[];
}
