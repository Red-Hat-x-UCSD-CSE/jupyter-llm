"""Cell-agent clarifying questions on REFINE CELL.

Every test feeds the live provider a fake model reply, so no API key or
network access is needed. The deterministic provider must never ask.
"""

import json
import unittest
from types import SimpleNamespace

from jupyter_ai_first.branches import GeneratedCell
from jupyter_ai_first.providers import (
    CellClarification,
    CellRevision,
    DeterministicProvider,
    OpenAICompatibleProvider,
    ProviderError,
    refinement_payload,
)


def _cell() -> GeneratedCell:
    return GeneratedCell(
        id="clean",
        title="Clean data",
        purpose="Prepare the survey table for analysis.",
        code="data = df",
        inputs=["df"],
        outputs=["data"],
    )


def _provider_replying(*replies: dict) -> OpenAICompatibleProvider:
    """Build a live provider whose model returns the given JSON replies in order."""

    provider = OpenAICompatibleProvider.__new__(OpenAICompatibleProvider)
    provider.model = "fake-model"
    provider.json_mode = "auto"
    provider.calls = []
    queue = list(replies)

    def fake_chat_completion(*, messages, structured=False):
        provider.calls.append(messages)
        content = json.dumps(queue.pop(0))
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])

    provider._chat_completion = fake_chat_completion
    return provider


def _refine(provider, **extra):
    return provider.refine_cell(
        request="handle the missing values",
        cell=_cell(),
        current_code="data = df",
        prior_cell_ids=[],
        **extra,
    )


class CellClarificationTests(unittest.TestCase):
    def test_ambiguous_request_returns_question_with_options(self):
        provider = _provider_replying({
            "question": "Drop rows with missing values, or fill them?",
            "options": ["Drop rows", "Fill with column median"],
        })

        result = _refine(provider)

        self.assertIsInstance(result, CellClarification)
        self.assertEqual(result.question, "Drop rows with missing values, or fill them?")
        self.assertEqual(result.options, ("Drop rows", "Fill with column median"))

    def test_clear_request_still_returns_revision(self):
        provider = _provider_replying({"code": "data = df.rename(columns=str.lower)", "summary": "Lowercased columns."})

        result = _refine(provider)

        self.assertIsInstance(result, CellRevision)
        self.assertEqual(result.code, "data = df.rename(columns=str.lower)")

    def test_first_request_prompt_allows_a_question(self):
        provider = _provider_replying({"code": "data = df", "summary": "No change."})

        _refine(provider)

        system = provider.calls[0][0]["content"]
        self.assertIn('Shape 2, a clarifying question: {"question"', system)
        self.assertIn("you must use shape 2 and let the user choose", system)
        self.assertIn("naming, style, formatting), use shape 1", system)

    def test_answer_is_sent_with_original_instruction_and_forbids_another_question(self):
        provider = _provider_replying({"code": "data = df.dropna()", "summary": "Dropped incomplete rows."})

        result = _refine(
            provider,
            clarification_question="Drop rows with missing values, or fill them?",
            clarification_answer="Drop rows",
        )

        self.assertIsInstance(result, CellRevision)
        self.assertEqual(result.code, "data = df.dropna()")
        system, user = provider.calls[0][0]["content"], provider.calls[0][1]["content"]
        self.assertIn("Requested refinement: handle the missing values", user)
        self.assertIn("Your clarifying question: Drop rows with missing values, or fill them?", user)
        self.assertIn("User's answer: Drop rows", user)
        self.assertIn("Do not ask another question", system)
        self.assertNotIn("Shape 2", system)

    def test_second_question_after_answer_is_rejected(self):
        provider = _provider_replying({"question": "Which rows?", "options": ["All", "Some"]})

        with self.assertRaisesRegex(ProviderError, "another question"):
            _refine(provider, clarification_question="Drop or fill?", clarification_answer="Drop rows")

    def test_malformed_questions_are_rejected_not_repaired(self):
        bad_replies = [
            ({"question": "Drop or fill?", "options": ["Drop rows"]}, "2 to 4"),
            ({"question": "Drop or fill?", "options": ["a", "b", "c", "d", "e"]}, "2 to 4"),
            ({"question": "Drop or fill?", "options": ["Drop", "drop"]}, "duplicate"),
            ({"question": "Drop or fill?", "options": ["Drop", "  "]}, "empty answer"),
            ({"question": "Drop or fill?", "options": ["Drop", "x" * 81]}, "too long"),
            ({"question": "Drop or fill?", "options": "Drop, Fill"}, "no options list"),
            ({"question": "   ", "options": ["Drop", "Fill"]}, "empty clarifying question"),
        ]
        for reply, message in bad_replies:
            with self.subTest(reply=reply):
                with self.assertRaisesRegex(ProviderError, message):
                    _refine(_provider_replying(reply))

    def test_options_are_trimmed(self):
        provider = _provider_replying({"question": " Drop or fill? ", "options": ["  Drop  rows ", "Fill\nwith median"]})

        result = _refine(provider)

        self.assertEqual(result.question, "Drop or fill?")
        self.assertEqual(result.options, ("Drop rows", "Fill with median"))

    def test_options_carry_code_from_the_same_reply(self):
        provider = _provider_replying({
            "question": "Drop rows with missing values, or fill them?",
            "options": [
                {"label": "Drop rows", "code": "data = df.dropna()"},
                {"label": "Fill with median", "code": "data = df.fillna(df.median(numeric_only=True))"},
            ],
        })

        result = _refine(provider)

        self.assertEqual(len(provider.calls), 1)
        self.assertEqual(result.options, ("Drop rows", "Fill with median"))
        self.assertEqual(result.option_code, ("data = df.dropna()", "data = df.fillna(df.median(numeric_only=True))"))
        self.assertEqual(result.option_problems, (None, None))

    def test_bad_option_code_disables_only_that_option(self):
        provider = _provider_replying({
            "question": "Drop or fill?",
            "options": [
                {"label": "Drop rows", "code": "data = df.dropna()"},
                {"label": "Fill in place", "code": "df.fillna(0, inplace=True)"},
                {"label": "Broken", "code": "data = df.dropna("},
                "Ask me later",
            ],
        })

        result = _refine(provider)

        self.assertEqual(result.option_code[0], "data = df.dropna()")
        self.assertEqual(result.option_code[1:], (None, None, None))
        self.assertIn("declares outputs not assigned", result.option_problems[1])
        self.assertIn("invalid Python", result.option_problems[2])
        self.assertIn("no code", result.option_problems[3])

    def test_deterministic_provider_never_asks(self):
        result = DeterministicProvider().refine_cell(
            request="handle the missing values",
            cell=_cell(),
            current_code="data = df",
            prior_cell_ids=[],
        )

        self.assertIsInstance(result, CellRevision)
        self.assertEqual(result.code, "data = df")

    def test_payload_is_tagged_with_kind_for_the_view(self):
        self.assertEqual(
            refinement_payload(CellClarification(
                question="Drop or fill?",
                options=("Drop", "Fill"),
                option_code=("data = df.dropna()", None),
                option_problems=(None, "The agent wrote no code for this option."),
            )),
            {"kind": "clarification", "question": "Drop or fill?", "options": [
                {"label": "Drop", "code": "data = df.dropna()", "problem": None},
                {"label": "Fill", "code": None, "problem": "The agent wrote no code for this option."},
            ]},
        )
        self.assertEqual(
            refinement_payload(CellRevision(code="data = df", summary="Same.")),
            {"kind": "revision", "code": "data = df", "summary": "Same."},
        )


if __name__ == "__main__":
    unittest.main()
