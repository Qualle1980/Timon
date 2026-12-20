/** One picture order of the video studio, as `GET /api/video-factory/picture-orders` answers it. */
export type PictureOrder = {
  name: string; got: number; of: number; state: string; ordered_at: number; looked_at: number | null; last_picture_at: number | null;
};

/** The text key of an order's line. A state this app does not know yet reads as "stopped", never as "still waiting". */
export function pictureOrderKey(order: PictureOrder): string {
  if (order.state === 'complete') return 'cockpit.board.pictures.complete';
  if (order.state === 'waiting') return order.looked_at === null ? 'cockpit.board.pictures.ordered' : 'cockpit.board.pictures.waiting';
  if (order.state === 'bounced') return 'cockpit.board.pictures.bounced';
  return 'cockpit.board.pictures.stopped';
}

/** The answer's orders; anything malformed is dropped. */
export function pictureOrdersOf(body: unknown): PictureOrder[] {
  const orders = (body as { orders?: unknown } | null)?.orders;
  if (!Array.isArray(orders)) return [];
  return orders.filter((o): o is PictureOrder => !!o && typeof o.name === 'string' && typeof o.got === 'number' && typeof o.of === 'number' && typeof o.state === 'string');
}
