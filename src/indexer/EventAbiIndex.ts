import { EventFragment } from 'dequanto/abi/fragments';
import { TEth } from 'dequanto/models/TEth';
import { TAbiItem } from 'dequanto/types/TAbi';

/** Match canonical signatures against the original ABI to retain indexed flags and names. */
export class EventAbiIndex {
    readonly byTopic = new Map<string, TAbiItem>();
    private byName = new Map<string, TEth.Hex[]>();
    private bySignature = new Map<string, TEth.Hex>();

    constructor(abi: TAbiItem[] = []) {
        for (let item of abi) {
            if (item.type !== 'event' || item.anonymous) {
                continue;
            }
            let fragment = EventFragment.from(item);
            let topic = fragment.topicHash as TEth.Hex;
            this.byTopic.set(topic, item);
            this.bySignature.set(fragment.format('sighash'), topic);
            let topics = this.byName.get(item.name) ?? [];
            if (!topics.includes(topic)) {
                topics.push(topic);
            }
            this.byName.set(item.name, topics);
        }
    }

    resolve(events: string[]): string[] {
        if (events.length === 1 && events[0] === '*') {
            return events;
        }
        let selected = new Set<string>();
        for (let event of events) {
            if (this.byTopic.has(event.toLowerCase())) {
                selected.add(event.toLowerCase());
                continue;
            }
            let topic = this.bySignature.get(event);
            let matches = topic == null ? this.byName.get(event) : [topic];
            if (matches == null) {
                throw new Error(`Event ${event} was not found in the contract ABI`);
            }
            for (let match of matches) {
                selected.add(match);
            }
        }
        return [...selected];
    }

    /** Legacy rows without topic0 are safe to reuse only for unambiguous names. */
    uniqueTopic(name: string) {
        let topics = this.byName.get(name);
        return topics?.length === 1 ? topics[0] : undefined;
    }
}
