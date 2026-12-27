import { EventEmitter } from 'node:events';

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(10_000);

export function emitOrderEvent(orderId, event) {
  const payload = { ...event, order_id: orderId, at: new Date().toISOString() };
  for (const listener of orderEvents.listeners(`order:${orderId}`)) {
    try {
      listener(payload);
    } catch (error) {
      console.error('order event listener failed', error);
    }
  }
}
