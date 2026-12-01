"""Live capture: echo filtering and merging speech into the event stream.

Run:  cd pipeline && uv run python -m unittest discover tests
"""

import unittest

from replicator.live import drop_echoes, merge, say_events


def u(speaker, t0, t1, text):
    return {"speaker": speaker, "t0": t0, "t1": t1, "text": text}


class Echoes(unittest.TestCase):
    def test_exact_echo_of_the_call_is_dropped(self):
        them = u("them", 12.5, 14.2, "Let's check the incident list.")
        self.assertEqual(drop_echoes([them, u("me", 12.6, 14.2, "Let's check the incident list.")]), [them])

    def test_misheard_echo_covering_the_same_time_is_dropped(self):
        # seen in a real capture: the mic's copy of "Error rate is up."
        them = u("them", 10.26, 12.54, "Error rate is up.")
        self.assertEqual(drop_echoes([them, u("me", 10.27, 12.61, "Their rate is off.")]), [them])

    def test_my_own_words_while_they_talk_are_kept(self):
        lines = [u("them", 10.0, 14.0, "The error rate just jumped on checkout."),
                 u("me", 11.0, 12.0, "Sure, I'll look.")]
        self.assertEqual(drop_echoes(lines), lines)

    def test_echo_of_a_sentence_the_call_split_in_two_is_dropped(self):
        # seen in a real capture: the call's audio split one narrated sentence, the mic heard it whole
        a = u("them", 100.0, 103.0, "So our travel buddy server got a public IP address,")
        b = u("them", 103.0, 107.5, "which means any device on the internet can reach our server.")
        me = u("me", 100.4, 107.6, "So our travel body server got a public IP address, which means any device on the internet can reach our server.")
        self.assertEqual(drop_echoes([a, b, me]), [a, b])

    def test_me_repeating_them_much_later_is_kept(self):
        lines = [u("them", 10.0, 12.0, "Ship it on Friday."), u("me", 30.0, 32.0, "Ship it on Friday.")]
        self.assertEqual(drop_echoes(lines), lines)


class Merge(unittest.TestCase):
    def test_speech_lands_between_board_events_in_time_order(self):
        board = ["@00:00 KEY\nboard 1000x600\n", '@00:12 Δ\n~ "a" -> "b"\n']
        said = say_events([u("them", 9.6, 11.0, 'He said "go".')])
        self.assertEqual(merge(board, said),
                         '@00:00 KEY\nboard 1000x600\n\n@00:10 SAY them "He said \\"go\\"."\n\n@00:12 Δ\n~ "a" -> "b"\n')


if __name__ == "__main__":
    unittest.main()
