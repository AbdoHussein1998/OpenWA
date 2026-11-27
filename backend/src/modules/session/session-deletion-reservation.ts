/** Reserved nodeId namespace for non-expiring deletion reservations, never runtime leases. */
export const isDeletionReservation = (owner: string | null | undefined): boolean =>
  typeof owner === 'string' && owner.startsWith('purge:');
