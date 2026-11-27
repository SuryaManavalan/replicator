"""Live-stream updates: board diffs and the confirm/commit decision.

Run:  cd pipeline && uv run python -m unittest discover tests
"""

import unittest

from replicator.board import Board, Code, Edge, Shape
from replicator.diff import diff
from replicator.video import confirm_change


def code(lines, start=None):
    return Board(1000, 600, [Code(10, 10, 300, 20 * len(lines), lines, start=start)])


class PlainCode(unittest.TestCase):
    def test_changed_line_is_in_place_without_a_line_number(self):
        self.assertEqual(diff(code(["x = 1", "y = 2", "z = 3"]), code(["x = 1", "y = 5", "z = 3"])),
                         ['~ "y = 2" -> "y = 5"'])

    def test_added_line_has_no_invented_number(self):
        lines = diff(code(["a()", "b()"]), code(["a()", "b()", "c()"]))
        self.assertEqual(lines, ['+ code "c()"'])

    def test_numbered_code_keeps_its_line_numbers(self):
        self.assertEqual(diff(code(["x = 1", "y = 2"], start=10), code(["x = 1", "y = 5"], start=10)),
                         ['~ line 11: "y = 2" -> "y = 5"'])


class UnlabelledEdges(unittest.TestCase):
    def nodes(self, dx=0):
        return Shape("ellipse", 10 + dx, 10, 50, 50), Shape("ellipse", 300 + dx, 10, 50, 50)

    def test_new_edge_between_unlabelled_shapes_is_announced(self):
        a, b = self.nodes()
        a2, b2 = self.nodes()
        a2.id, b2.id = "ellipse1", "ellipse2"
        lines = diff(Board(1000, 600, [a, b]), Board(1000, 600, [a2, b2], [Edge(a2, b2)]))
        self.assertEqual(lines, ["+ #ellipse1 -> #ellipse2"])

    def test_same_edge_on_a_new_frame_is_not_a_change(self):
        a, b = self.nodes()
        a2, b2 = self.nodes(dx=3)  # re-detected a few px off, ids reassigned
        a2.id, b2.id = "n9", "n8"
        self.assertEqual(diff(Board(1000, 600, [a, b], [Edge(a, b)]), Board(1000, 600, [a2, b2], [Edge(a2, b2)])), [])


class ConfirmChange(unittest.TestCase):
    def test_glitch_in_first_frame_and_new_change_in_second_commits_nothing(self):
        # now: X real + G glitch; after: X + Y (Y appeared during the confirm window)
        action, lines, pick = confirm_change(["X", "G"], ["X", "Y"], ["G back", "Y"])
        self.assertEqual((action, lines, pick), ("unsettled", None, None))

    def test_everything_held_commits_the_second_frame(self):
        self.assertEqual(confirm_change(["X"], ["X"], []), ("Δ 1", ["X"], "second"))

    def test_new_change_in_second_frame_commits_the_first(self):
        # Y isn't confirmed yet: committing the first frame leaves it for next step
        self.assertEqual(confirm_change(["X"], ["X", "Y"], ["Y"]), ("Δ 1", ["X"], "first"))

    def test_glitch_only_commits_the_second_frame(self):
        self.assertEqual(confirm_change(["X", "G"], ["X"], ["G back"]), ("Δ 1", ["X"], "second"))


if __name__ == "__main__":
    unittest.main()
