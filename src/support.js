import { notFound } from './errors.js';
import { getOrder } from './order-service.js';

export async function getOrderTool(orderId) {
  const order = await getOrder(orderId);
  if (!order) throw notFound('Order');
  return order;
}

export function classifyDelayReason(order) {
  if (order.status === 'DELIVERED') return { code: 'NONE', label: 'Delivered' };
  if (order.status === 'CANCELLED') return { code: 'CANCELLED', label: 'Order cancelled' };
  if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') return { code: 'PAYMENT_PENDING', label: 'Payment confirmation is pending' };
  if (order.status === 'READY' && order.assigned_rider_id) return { code: 'RIDER_ASSIGNED', label: 'A rider is assigned and heading to the restaurant' };
  if (order.status === 'READY' && !order.assigned_rider_id) return { code: 'WAITING_FOR_RIDER', label: 'Waiting for a nearby rider to accept' };
  if (order.status === 'ACCEPTED') return { code: 'RESTAURANT_PREPARING', label: 'Restaurant is preparing the order' };
  if (order.status === 'PICKED_UP') return { code: 'IN_TRANSIT', label: 'Rider is on the way' };
  return { code: 'ORDER_PROCESSING', label: 'Order is being processed' };
}

export async function answerSupport({ orderId, order_id, question }) {
  const order = await getOrderTool(orderId || order_id);
  const delay = classifyDelayReason(order);
  const etaMinutes = order.status === 'PICKED_UP' ? order.eta_minutes : null;
  const answer = question?.toLowerCase().includes('late')
    ? `Your order is ${order.status.toLowerCase().replace('_', ' ')}. ${delay.label}.`
    : order.status === 'PICKED_UP'
      ? `Your order has been picked up and is in transit${etaMinutes ? `, with an estimated ${etaMinutes} minutes remaining` : ''}.`
      : `Your order is currently ${order.status.toLowerCase().replace('_', ' ')}. ${delay.label}.`;
  return { answer, order_id: order.id, status: order.status, delay_reason: delay, eta_minutes: etaMinutes };
}
