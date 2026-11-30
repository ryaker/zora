/**
 * OwnerNotifier — sends Zora's own notices to the owner by direct message on
 * whichever channels he is reachable (#PRNUM).
 *
 * Used by the daily audit fingerprint and the repeated-block notice. Same
 * targeting as approval questions (`ChannelApprovalBridge`): the configured
 * approvers, else every trusted_admin on every adapter. Team mailboxes are
 * never a target. Zora speaking to Richard as herself needs no approval, so
 * this sends directly.
 */
import type { ChannelIdentity } from '../types/channel.js';
import type { IChannelAdapter } from './channel-adapter.js';
import type { ApproverIdentity } from './channel-approval-bridge.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('owner-notifier');

export type NotifyOwner = (text: string) => Promise<number>;

export class OwnerNotifier {
  constructor(
    private readonly _owners: ApproverIdentity[],
    private readonly _adapters: () => IChannelAdapter[],
  ) {}

  get ownerCount(): number {
    return this._owners.length;
  }

  /** @returns how many direct messages were delivered. */
  async notify(text: string): Promise<number> {
    const adapters = new Map(
      this._adapters()
        .filter((a) => a.name !== 'team' && !a.name.startsWith('team:'))
        .map((a) => [a.name, a]),
    );
    let delivered = 0;
    for (const owner of this._owners) {
      const adapter = adapters.get(owner.adapter);
      if (!adapter) continue;
      const to: ChannelIdentity = { type: owner.adapter, phoneNumber: owner.id, isLinkedDevice: false };
      try {
        await adapter.send(to, 'direct', text);
        delivered++;
      } catch (err) {
        log.warn({ adapter: adapter.name, errName: err instanceof Error ? err.name : typeof err }, 'Owner notice send failed');
      }
    }
    if (delivered === 0) log.warn('Owner notice not delivered: no owner reachable on any channel');
    return delivered;
  }
}
