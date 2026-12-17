export type OrderStatus = "ordered" | "shipped" | "out_for_delivery" | "delayed" | "refunded";
export interface Order {
  id: string; item: string; price: number; status: OrderStatus;
  deliveryDate: string; payment: "cod" | "prepaid";
}

export function mockOrders(now = new Date()): Order[] {
  const date = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  return [
    { id: "ORD-48213", item: "Nike Air Zoom Pegasus 41", price: 8999, status: "ordered", deliveryDate: date(4), payment: "prepaid" },
    { id: "ORD-48214", item: "JBL Go 4 speaker", price: 3499, status: "shipped", deliveryDate: date(2), payment: "cod" },
    { id: "ORD-48215", item: "Sony WH-CH520 headphones", price: 4490, status: "out_for_delivery", deliveryDate: date(0), payment: "cod" },
    { id: "ORD-48216", item: "Blue Tokai coffee", price: 649, status: "delayed", deliveryDate: date(3), payment: "prepaid" },
    { id: "ORD-48217", item: "iPhone 16 Pro MagSafe case", price: 1499, status: "refunded", deliveryDate: date(-1), payment: "prepaid" },
  ];
}

export function orderMessage(order: Order): string {
  const amount = `₹${order.price.toLocaleString("en-IN")}`;
  const date = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", timeZone: "Asia/Kolkata" })
    .format(new Date(`${order.deliveryDate}T12:00:00Z`));
  const messages: Record<OrderStatus, string> = {
    ordered: `Aapka ${order.item} ka order confirm ho gaya hai. Total ${amount} hai, aur delivery ${date} tak expected hai.`,
    shipped: `Good news! Aapka ${order.item} ship ho chuka hai. ${date} tak deliver ho jayega.`,
    out_for_delivery: `Aapka ${order.item} aaj, ${date}, out for delivery hai. Delivery partner aapko call karega.`,
    delayed: `Maaf kijiye, aapke ${order.item} ki delivery mein delay ho gaya hai. Nayi expected delivery date ${date} hai.`,
    refunded: `Aapke ${order.item} ka ${amount} refund process ho gaya hai. Aapke original payment method mein 5 se 7 working days mein aa jayega.`,
  };
  return messages[order.status] + (order.status === "refunded" ? "" : order.payment === "cod"
    ? ` Cash on delivery ke liye ${amount} ready rakhiye.` : " Payment prepaid hai, delivery par kuch pay nahi karna hai.");
}
