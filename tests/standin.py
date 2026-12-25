"""A stand-in for Moss that answers from a script. Used by the tests, never by the app."""

import json

from moss.inference import Response, ResponseFunctionToolCall, ResponseStreamEvent, ResponseUsage


class Stream:
    def __init__(self, text):
        self.events = [ResponseStreamEvent(type="response.output_text.delta", delta=part) for part in text]

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def __aiter__(self):
        for event in self.events:
            yield event

    async def get_final_response(self):
        return Response(usage=ResponseUsage(input_tokens=10, output_tokens=5))


class ScriptedMoss:
    def __init__(self, *verdicts, tools=()):
        self.verdicts, self.tools, self.requests = list(verdicts), tools, []
        self.responses = self

    async def close(self):
        pass

    async def create(self, **request):
        self.requests.append(request)
        if request.get("stream"):
            return Stream(self.verdicts.pop(0))
        calls = [ResponseFunctionToolCall(call_id=f"c{i}", name=n, arguments=json.dumps(a)) for i, (n, a) in enumerate(self.tools)]
        return Response(output=calls, usage=ResponseUsage())

    @property
    def tool_requests(self):
        return [r for r in self.requests if "tools" in r]
