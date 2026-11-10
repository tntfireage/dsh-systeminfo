# Consumer plugin example

This tiny plugin shows how another DSH plugin consumes the `systemInfo` service
exposed by `dsh-systeminfo`.

```js
export const inject = ['systemInfo']

export function apply(ctx) {
  ctx.effect(() => {
    const timer = setInterval(async () => {
      const snapshot = await ctx.systemInfo.snapshot({ processLimit: 10, processSort: 'cpu' })
      console.log(snapshot.cpu.usagePercent, snapshot.memory.usedPercent)
    }, 5000)
    timer.unref?.()
    return () => clearInterval(timer)
  })
}
```

## API

```ts
ctx.systemInfo.snapshot({ processLimit?, processSort? })  // Promise<SystemSnapshot>
ctx.systemInfo.processes({ sort?, limit? })              // Promise<ProcessRow[]>
ctx.systemInfo.energy({ limit? })                        // Promise<EnergySnapshot>
ctx.systemInfo.disks()                                   // Promise<DiskRow[]>
ctx.systemInfo.cpu()                                     // Promise<CpuSnapshot>
ctx.systemInfo.memory()                                  // Promise<MemorySnapshot>
ctx.systemInfo.gpu()                                     // Promise<GpuSnapshot>
ctx.systemInfo.users()                                   // Promise<UserRow[]>
```

The full snapshot shape is documented in
[`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) section 6.

## Local verification

This example is installed temporarily during `dsh-systeminfo` end-to-end
verification. Once both plugins are enabled:

```sh
curl -s http://127.0.0.1:<web-port>/systeminfo-probe | jq
```