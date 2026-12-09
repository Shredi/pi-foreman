"""pr_batch rows carry the PR's plain-text body (`bodyText`), bounded for the answer size (D350)."""
import json
import unittest

import test_safe_ops_pr as prt
import pr_ops

EMOJI = "\U0001F600"  # 12 bytes in the ASCII-escaped JSON form
TOKEN = "Zq9Xw8Er7Ty6Ui5Op4As3"  # 21 characters: below the reader's redaction floor of 24


class BodyTest(prt.RepoLessCase):
    def rows(self, bodies, watch=False, nodes=()):
        prs = [{"repo": "acme/lib", "n": i + 1} for i in range(len(bodies))]
        resp = {"data": {"r%d" % i: prt.gql_pr(i + 1, prt.rollup(*nodes), bodyText=b, headRefOid="abc1234567", baseRefName="main", updatedAt="u")
                         for i, b in enumerate(bodies)}}
        self.scn({"gh api graphql": {"stdout": prt.j(resp)}})
        res = self.ok(self.at("pr_batch", prs=prs, watch=watch))
        return res

    def test_the_query_asks_for_bodyText(self):
        self.rows(["x"])
        self.assertIn(" bodyText ", json.loads(self.calls()[0]["body"])["query"])

    def test_an_ascii_body_is_cut_to_2000_characters(self):
        got = self.rows(["aaaa " * 600])["prs"][0]["bodyText"]
        self.assertEqual(got, ("aaaa " * 600)[:2000].rstrip())
        self.assertLessEqual(len(got), 2000)
        self.assertGreater(len(got), 1900)

    def test_a_short_body_passes_raw(self):
        self.assertEqual(self.rows(["line one\n\nline  two"])["prs"][0]["bodyText"], "line one\n\nline  two")

    def test_an_emoji_body_stays_within_4000_escaped_bytes(self):
        got = self.rows([(EMOJI + " ") * 1500])["prs"][0]["bodyText"]
        self.assertLessEqual(len(json.dumps(got)), 4000)
        self.assertGreater(len(got), 300)
        self.assertTrue(set(got) == {EMOJI, " "})

    def test_a_cut_body_without_whitespace_leaves_the_key_out(self):
        for b in ("a" * 3000, EMOJI * 1500):
            self.assertNotIn("bodyText", self.rows([b])["prs"][0])

    def test_a_cut_body_without_whitespace_before_the_cut_keeps_no_token_prefix(self):
        tok = "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0UvWxYz"
        body = "\u00e9" * 300 + "\u200b" * 364 + tok + " tail words"
        self.assertFalse(any(c.isspace() for c in body[:664]))
        self.assertIsNone(pr_ops._bounded_body(body))
        self.assertNotIn("bodyText", self.rows([body])["prs"][0])

    def test_a_cut_never_leaves_a_token_prefix_after_newline_runs(self):
        body = "ab\n\n\n\n" * 666 + TOKEN + " tail words"  # joined, the token starts at char 1998
        got = self.rows([body])["prs"][0]["bodyText"]
        self.assertNotIn(TOKEN[:3], got)
        self.assertEqual(got, " ".join(["ab"] * 666)[:2000].rstrip())
        self.assertNotIn("\n", got)

    def test_a_cut_never_leaves_a_token_prefix_in_an_emoji_body(self):
        body = (EMOJI + "\n\n\n") * 307 + TOKEN + " tail words"  # joined, 307 * 13 = 3991 bytes, then room for 7 token bytes
        got = self.rows([body])["prs"][0]["bodyText"]
        self.assertLessEqual(len(json.dumps(got)), 4000)
        self.assertNotIn(TOKEN[:3], got)
        self.assertTrue(set(got) <= {EMOJI, " "})

    def test_an_empty_or_missing_body_leaves_the_key_out(self):
        for b in ("", None, 5):
            self.assertNotIn("bodyText", self.rows([b])["prs"][0])

    def test_worst_case_batch_stays_under_1_MB(self):
        nodes = [prt.run("job-%03d-%s" % (i, "x" * 90), conclusion="FAILURE" if i % 2 else "SUCCESS") for i in range(150)]
        res = self.rows([(EMOJI + " ") * 2000] * 50, watch=True, nodes=nodes)
        self.assertEqual(len(res["prs"]), 50)
        size = len((json.dumps(res) + "\n").encode())
        print("worst-case 50-PR batch answer: %d bytes" % size)
        self.assertLess(size, 1024 * 1024)
        for p in res["prs"]:
            self.assertLessEqual(len(json.dumps(p["bodyText"])), 4000)
            self.assertGreater(len(json.dumps(p["runs"])), 8000)


if __name__ == "__main__":
    unittest.main()
