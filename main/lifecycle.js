// The main process's module registry: one place that knows each long-lived module's page events and how
// to stop it, so a module added at startup cannot be forgotten at quit.
//
//   const life = new Lifecycle();
//   life.wire((channel, payload) => ...);           // the page sink; entries added later are wired on add
//   life.add('chats', chats, {
//     stop: (x) => x.closeAll(),                   // optional: an entry without stop is skipped at quit
//     events: {
//       chat: 'chat:event',                        // module event -> page channel, payload as it is
//       other: (p) => ['x:other', p.part],         // or a mapping: [channel, payload]; falsy sends nothing
//     },
//   });
//   life.stopAll(['watcher', 'chats']);            // named order first, then the rest in reverse registration
//
// Events are subscribed in registration order, each at the moment both the entry and the sink exist, so a
// module's page listener keeps its place among that module's other listeners. One entry's failing stop is
// logged and the rest still stop. Conditional fan-out (a single owner window) stays with the caller.
class Lifecycle {
  constructor({ log = (...a) => console.error(...a) } = {}) {
    this.entries = [];
    this.send = null;
    this.log = log;
  }

  add(name, instance, { stop = null, events = null } = {}) {
    if (this.entries.some((e) => e.name === name)) throw new Error(`lifecycle: "${name}" is registered twice`);
    const entry = { name, instance, stop, events, wired: false };
    this.entries.push(entry);
    if (this.send) this.wireEntry(entry);
    return instance;
  }

  // send(channel, payload) receives every forwarded module event.
  wire(send) {
    this.send = send;
    for (const e of this.entries) this.wireEntry(e);
  }

  wireEntry(entry) {
    if (entry.wired || !entry.events) return;
    entry.wired = true;
    for (const [event, to] of Object.entries(entry.events)) {
      if (typeof to === 'function') {
        entry.instance.on(event, (payload) => {
          const out = to(payload);
          if (out) this.send(out[0], out[1]);
        });
      } else {
        entry.instance.on(event, (payload) => this.send(to, payload));
      }
    }
  }

  names() { return this.entries.map((e) => e.name); }

  // order: names stopped first, in that order; every other stoppable entry follows in reverse registration
  // order. Synchronous: a stop that returns a promise is not awaited. Returns the [{ name, error }] caught.
  stopAll(order = []) {
    const byName = new Map(this.entries.map((e) => [e.name, e]));
    const seq = [];
    for (const n of order) {
      const e = byName.get(n);
      if (!e) { this.log(`lifecycle: no entry "${n}" to stop`); continue; }
      if (!seq.includes(e)) seq.push(e);
    }
    for (const e of [...this.entries].reverse()) if (!seq.includes(e)) seq.push(e);
    const errors = [];
    for (const e of seq) {
      if (!e.stop) continue;
      try { e.stop(e.instance); } catch (error) {
        errors.push({ name: e.name, error });
        this.log(`lifecycle: stopping ${e.name} failed:`, error);
      }
    }
    return errors;
  }
}

module.exports = { Lifecycle };
