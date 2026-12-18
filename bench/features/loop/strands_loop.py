# N agent runs with Strands Agents (Agent + @tool, OpenAI model provider), C at a time (threads). Prints right answers.
import os, sys
from concurrent.futures import ThreadPoolExecutor
from strands import Agent, tool
from strands.models.openai import OpenAIModel
N, C = int(os.environ.get("N", 100)), int(os.environ.get("C", 1))

@tool
def clock(city: str) -> str:
    """The local time in a city (a toy clock)."""
    return f"12:00 in {city}"

def worker(n):
    model = OpenAIModel(client_args={"base_url": os.environ["OPENAI_BASE_URL"], "api_key": os.environ["OPENAI_API_KEY"]}, model_id="mock")
    ok = 0
    for _ in range(n):
        agent = Agent(model=model, system_prompt="Answers in text.", tools=[clock], callback_handler=None)
        r = str(agent("what time is it in Paris")).strip()
        if r == "It is 12:00 in Paris.": ok += 1
    return ok

with ThreadPoolExecutor(C) as ex:
    print(sum(ex.map(worker, [N // C] * C)))
