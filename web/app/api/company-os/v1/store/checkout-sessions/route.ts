// Leave time to release the subscription and idempotency key after a 10-second provider timeout.
export const maxDuration = 60;
export { storeCheckoutSessions as POST } from "../../storeHandlers";
