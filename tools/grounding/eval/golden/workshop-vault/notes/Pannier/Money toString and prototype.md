---
tags: [pannier, typescript, javascript]
created: 2026-07-09
---
# Money: toString, prototype and log lines

Invoices in Pannier hold amounts in a small value class `Money` (integer cents plus a currency code).

## The log line that said [object Object]
A template string like `` `total ${price}` `` calls `toString()`. We had not defined one, so `Object.prototype.toString` answered with `[object Object]`. Putting a method on the class puts it on `Money.prototype`, which every instance shares:

```ts
class Money {
  constructor(readonly cents: number, readonly currency = "EUR") {}
  toString() { return (this.cents / 100).toFixed(2) + " " + this.currency; }
  toJSON() { return { cents: this.cents, currency: this.currency }; }
}
```

## Points worth remembering
- `toString` is for humans and string concatenation; `JSON.stringify` looks for `toJSON` instead. Defining only one leaves the other output wrong.
- Methods live on the prototype, own fields on the instance. `Object.keys(new Money(5))` lists `cents` and `currency`, not `toString`.
- Arrow-function class fields are copied to every instance and do not appear on the prototype, so they break `Money.prototype.toString.call(x)` tricks and spy-on-prototype tests.
- `valueOf` was intentionally **not** defined: `a + b` on two Money values should be a type error, not string joining.

See [[Naming conventions]] for how we name such classes.
