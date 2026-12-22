# Bug: SlotWindow fields undefined in the constructor

## Symptom
`new RecurringWindow(start, 30)` threw `TypeError: Cannot read properties of undefined (reading 'getTime')` inside the `SlotWindow` constructor, only after we raised the compile target to ES2022.

## Code
```ts
class SlotWindow {
  slots: Date[] = this.build();          // field initialiser
  constructor(private start: Date, readonly lengthMin = 30) {}
  private build() {
    return [this.start.getTime(), this.start.getTime() + this.lengthMin * 60000]
      .map(t => new Date(t));
  }
}
```

## Cause
With `target: ES2022`, `useDefineForClassFields` defaults to true. Field initialisers then run **before** the parameter properties (`private start`) are assigned, so `this.start` is still undefined when `build()` runs. On older targets the compiler emitted the parameter assignments first, which hid the ordering problem.

## Fix
Move the work into the constructor body:
```ts
slots: Date[];
constructor(private start: Date, readonly lengthMin = 30) {
  this.slots = this.build();
}
```
Also set `"useDefineForClassFields": false` was rejected: we'd rather match the platform. The subclass `RecurringWindow` had the same pattern and got the same fix.

Found by the unit test `slotWindow.spec.ts`, case "builds two boundaries". Naming rules: [[Naming conventions]].
