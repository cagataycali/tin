import asyncio
import time

async def brew(drink: str, wait: float) -> str:
    await asyncio.sleep(wait)
    return f"{drink} is ready"

async def main():
    t0 = time.monotonic()
    tea = asyncio.create_task(brew("tea", 0.2))
    coffee = asyncio.create_task(brew("coffee", 0.3))
    print(await tea)
    print(await coffee)
    print("both in parallel" if time.monotonic() - t0 < 0.5 else "one after another")

asyncio.run(main())
