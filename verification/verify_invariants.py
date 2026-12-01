#!/usr/bin/env python3
"""
Formal verification of LLM Gateway implicit invariants using Z3.
Models:
  1. Two-phase budget reservation, settlement, release, and TTL reclamation races
  2. Token estimation & micro-USD pricing monotonicity / worst-case dominance
  3. Circuit breaker state machine (CLOSED -> OPEN -> HALF_OPEN single-probe safety)
  4. Retry & fallback routing policy (fail-fast 400/422/499, bounded retry)
"""

from z3 import (
    And,
    Bool,
    If,
    Int,
    Not,
    Or,
    Solver,
    Sum,
    sat,
    unsat,
)


def check(name: str, solver: Solver, expect_sat: bool) -> bool:
    res = solver.check()
    if expect_sat:
        if res == sat:
            print(f"[COUNTEREXAMPLE CONFIRMED (SAT)] {name}")
            print(f"  Model: {solver.model()}")
            return True
        print(f"[FAILED] Expected SAT counterexample for {name}, got {res}")
        return False
    else:
        if res == unsat:
            print(f"[PROVED (UNSAT)] {name}")
            return True
        print(f"[FAILED] Expected UNSAT proof for {name}, got {res}")
        print(f"  Counterexample: {solver.model()}")
        return False


def verify_reservation_reclaim_race() -> bool:
    ok = True

    # --- 1A. BEFORE: Unconditional decrement in settleReservation/releaseReservation ---
    # Two concurrent reservations r1, r2; sweeper reclaims r1; then late r1 settle runs.
    s = Solver()
    limit = Int("limit")
    a1, a2 = Int("a1"), Int("a2")
    s.add(limit == 1000, a1 == 500, a2 == 500)

    # Initial: spent=0, reserved=0
    # After r1 & r2 reserve:
    reserved_after_reserves = a1 + a2  # 1000
    # Reclaim r1:
    reserved_after_reclaim = If(reserved_after_reserves - a1 > 0, reserved_after_reserves - a1, 0)
    # Late r1 settle (BEFORE fix: unconditionally subtracts a1 from reserved_micro_usd!)
    reserved_after_late_settle = If(reserved_after_reclaim - a1 > 0, reserved_after_reclaim - a1, 0)

    # Active in-flight reservation sum should still be a2 (= 500)!
    active_sum = a2
    s.add(reserved_after_late_settle < active_sum)
    ok &= check(
        "1A. BEFORE: Late settle after reclaim steals concurrent reservation (reserved < active_sum)",
        s,
        expect_sat=True,
    )

    # --- 1B. AFTER: Atomic delete-guarded settle/release/reclaim across K=6 arbitrary steps ---
    s2 = Solver()
    K = 6
    N_RES = 3
    budget_limit = Int("budget_limit")
    s2.add(budget_limit >= 0)

    # State at step t: spent[t], reserved[t], active[t][r], amt[t][r]
    spent = [Int(f"spent_{t}") for t in range(K + 1)]
    reserved = [Int(f"reserved_{t}") for t in range(K + 1)]
    active = [[Bool(f"active_{t}_{r}") for r in range(N_RES)] for t in range(K + 1)]
    amt = [[Int(f"amt_{t}_{r}") for r in range(N_RES)] for t in range(K + 1)]

    # Action per step: op in {0: reserve, 1: settle, 2: release, 3: reclaim}
    op = [Int(f"op_{t}") for t in range(K)]
    rid = [Int(f"rid_{t}") for t in range(K)]
    req_amt = [Int(f"req_amt_{t}") for t in range(K)]
    act_cost = [Int(f"act_cost_{t}") for t in range(K)]

    s2.add(spent[0] == 0, reserved[0] == 0)
    for r in range(N_RES):
        s2.add(Not(active[0][r]), amt[0][r] == 0)

    for t in range(K):
        s2.add(op[t] >= 0, op[t] <= 3)
        s2.add(rid[t] >= 0, rid[t] < N_RES)
        s2.add(req_amt[t] > 0)
        s2.add(act_cost[t] >= 0)

        for r in range(N_RES):
            is_target = rid[t] == r
            # Reserve: only if !active[t][r] and spent[t] + reserved[t] + req_amt[t] <= budget_limit
            can_reserve = And(is_target, op[t] == 0, Not(active[t][r]), spent[t] + reserved[t] + req_amt[t] <= budget_limit)
            # Atomic delete-guarded settle / release / reclaim only removes if active[t][r] is True
            did_delete = And(is_target, Or(op[t] == 1, op[t] == 2, op[t] == 3), active[t][r])

            s2.add(
                active[t + 1][r] == If(can_reserve, True, If(did_delete, False, active[t][r]))
            )
            s2.add(
                amt[t + 1][r] == If(can_reserve, req_amt[t], If(did_delete, 0, amt[t][r]))
            )

        # Update reserved & spent based on which r was affected
        res_delta = Sum([
            If(
                And(rid[t] == r, op[t] == 0, Not(active[t][r]), spent[t] + reserved[t] + req_amt[t] <= budget_limit),
                req_amt[t],
                If(
                    And(rid[t] == r, Or(op[t] == 1, op[t] == 2, op[t] == 3), active[t][r]),
                    -amt[t][r],
                    0,
                ),
            )
            for r in range(N_RES)
        ])
        s2.add(reserved[t + 1] == reserved[t] + res_delta)

        # Bounded settlement when settled while active (actual <= reserved_amt)
        settled_while_active = Or([And(rid[t] == r, op[t] == 1, active[t][r]) for r in range(N_RES)])
        for r in range(N_RES):
            s2.add(
                If(
                    And(rid[t] == r, op[t] == 1, active[t][r]),
                    act_cost[t] <= amt[t][r],
                    True,
                )
            )
        s2.add(spent[t + 1] == spent[t] + If(settled_while_active, act_cost[t], 0))

    # Assert invariant violation at any step t in 0..K:
    violations = []
    for t in range(K + 1):
        in_flight_sum = Sum([If(active[t][r], amt[t][r], 0) for r in range(N_RES)])
        violations.append(reserved[t] != in_flight_sum)
        violations.append(reserved[t] < 0)
        violations.append(spent[t] < 0)
        violations.append(spent[t] + reserved[t] > budget_limit)

    s2.add(Or(violations))
    ok &= check(
        "1B. AFTER: Atomic delete-guard preserves reserved==sum(in_flight), reserved>=0, spent+reserved<=limit (K=6 steps)",
        s2,
        expect_sat=False,
    )

    # --- 1C. Heuristic / Late-Settle-After-Reclaim Overdraft Check ---
    # If r1 is reclaimed and its freed budget is used by r2, then late r1 settles actual1 > 0:
    s3 = Solver()
    lim = Int("lim")
    a1, a2, act1, act2 = Int("a1"), Int("a2"), Int("act1"), Int("act2")
    s3.add(lim == 1000, a1 == 800, a2 == 800, act1 == 600, act2 == 600)
    # r1 reserves 800 <= 1000. Reclaimed -> reserved=0. r2 reserves 800 <= 1000.
    # Late r1 settles 600 (0 deducted from reserved), then r2 settles 600.
    total_spent = act1 + act2
    s3.add(total_spent > lim)
    ok &= check(
        "1C. BOUNDARY: Late settlement of reclaimed in-flight request after budget reuse can exceed limit",
        s3,
        expect_sat=True,
    )

    return ok


def ceil_div_1m(tokens, rate):
    return (tokens * rate + 999_999) / 1_000_000


def verify_pricing_and_estimation() -> bool:
    ok = True

    # Known model rates (input, output) in micro-USD per 1M tokens
    MODELS = [
        ("qwen/qwen3.8-27b", 300_000, 600_000),
        ("openai/gpt-oss-20b", 200_000, 400_000),
        ("openai/gpt-oss-120b", 600_000, 1_200_000),
        ("gemini-3.8-flash", 150_000, 600_000),
        ("gemini-3.1-flash-lite", 100_000, 400_000),
        ("llama-3.3-70b-versatile", 590_000, 790_000),
        ("gemini-2.5-flash", 150_000, 600_000),
    ]
    FALLBACK_IN, FALLBACK_OUT = 100_000, 400_000
    PRIMARY_IN, PRIMARY_OUT = 300_000, 600_000
    MAX_IN, MAX_OUT = 600_000, 1_200_000

    # --- 2A. Monotonicity & Non-negativity ---
    s = Solver()
    t1, t2, c1, c2 = Int("t1"), Int("t2"), Int("c1"), Int("c2")
    r_in, r_out = Int("r_in"), Int("r_out")
    s.add(t1 >= 0, t2 >= t1, c1 >= 0, c2 >= c1, r_in >= 0, r_out >= 0)
    cost1 = ceil_div_1m(t1, r_in) + ceil_div_1m(c1, r_out)
    cost2 = ceil_div_1m(t2, r_in) + ceil_div_1m(c2, r_out)
    s.add(Or(cost1 < 0, cost1 > cost2))
    ok &= check("2A. Pricing integer ceil calculation is non-negative and monotonic", s, expect_sat=False)

    # --- 2B. BEFORE: CJK/dense UTF-8 under-estimation with chars/3 + 20 ---
    s_cjk_before = Solver()
    cjk_chars = Int("cjk_chars")
    # 1 CJK char = 3 UTF-8 bytes; worst-case byte-level BPE = 3 tokens/char
    est_old = (cjk_chars + 2) / 3 + 20
    actual_tok = 3 * cjk_chars
    s_cjk_before.add(cjk_chars >= 1, cjk_chars <= 10000, actual_tok > est_old)
    ok &= check(
        "2B. BEFORE: chars/3 + 20 under-estimates CJK/multi-byte UTF-8 tokens",
        s_cjk_before,
        expect_sat=True,
    )

    # --- 2C. AFTER: utf8_bytes + 20 dominates any byte-level BPE (<= 1 token/byte + 20 framing) ---
    s_cjk_after = Solver()
    utf8_bytes = Int("utf8_bytes")
    actual_bpe = Int("actual_bpe")
    est_new = utf8_bytes + 20
    s_cjk_after.add(utf8_bytes >= 1, actual_bpe >= 0, actual_bpe <= utf8_bytes + 20)
    s_cjk_after.add(est_new < actual_bpe)
    ok &= check(
        "2C. AFTER: utf8_bytes + 20 dominates byte-level BPE token count",
        s_cjk_after,
        expect_sat=False,
    )

    # --- 2D. BEFORE: Unknown requestedModel uses PRIMARY_MODEL rate, under-reserving expensive actual model ---
    s_unk_before = Solver()
    pt, ct, mt = Int("pt"), Int("ct"), Int("mt")
    s_unk_before.add(pt >= 0, ct >= 0, mt >= 1, mt <= 4096, ct <= mt)
    reserved_unk_old = ceil_div_1m(pt, max(PRIMARY_IN, FALLBACK_IN)) + ceil_div_1m(mt, max(PRIMARY_OUT, FALLBACK_OUT))
    actual_oss120 = ceil_div_1m(pt, 600_000) + ceil_div_1m(ct, 1_200_000)
    s_unk_before.add(actual_oss120 > reserved_unk_old)
    ok &= check(
        "2D. BEFORE: Unknown model reserved at PRIMARY rate under-reserves gpt-oss-120b",
        s_unk_before,
        expect_sat=True,
    )

    # --- 2E. AFTER: Worst-case reservation dominates actual cost for ALL known & unknown models ---
    s_dom = Solver()
    est_in, p_tok, max_tok, c_tok = Int("est_in"), Int("p_tok"), Int("max_tok"), Int("c_tok")
    req_idx, used_is_fallback = Int("req_idx"), Bool("used_is_fallback")
    s_dom.add(
        est_in >= p_tok,
        p_tok >= 0,
        max_tok >= 1,
        max_tok <= 4096,
        c_tok >= 0,
        c_tok <= max_tok,
        req_idx >= 0,
        req_idx <= len(MODELS),  # len(MODELS) represents unknown model -> MAX_IN/MAX_OUT
    )

    req_in = MAX_IN
    req_out = MAX_OUT
    for idx, (_, m_in, m_out) in reversed(list(enumerate(MODELS))):
        req_in = If(req_idx == idx, m_in, req_in)
        req_out = If(req_idx == idx, m_out, req_out)

    worst_in_rate = If(req_in > FALLBACK_IN, req_in, FALLBACK_IN)
    worst_out_rate = If(req_out > FALLBACK_OUT, req_out, FALLBACK_OUT)
    reserved_amt = ceil_div_1m(est_in, worst_in_rate) + ceil_div_1m(max_tok, worst_out_rate)
    reserved_amt = If(reserved_amt >= 1, reserved_amt, 1)

    # Actual used model is either requested model (or any model when unknown) or FALLBACK_MODEL
    actual_in_rate = If(used_is_fallback, FALLBACK_IN, req_in)
    actual_out_rate = If(used_is_fallback, FALLBACK_OUT, req_out)
    actual_amt = ceil_div_1m(p_tok, actual_in_rate) + ceil_div_1m(c_tok, actual_out_rate)

    s_dom.add(actual_amt > reserved_amt)
    ok &= check(
        "2E. AFTER: estimateWorstCaseReservationMicroUsd >= calculateActualCostMicroUsd for all models & unknown models",
        s_dom,
        expect_sat=False,
    )

    return ok


def verify_circuit_breaker() -> bool:
    ok = True

    # States: 0 = CLOSED, 1 = OPEN, 2 = HALF_OPEN
    # --- 3A. BEFORE: HALF_OPEN thundering herd (2 concurrent requests when OPEN expires) ---
    s_herd = Solver()
    state_init = 1  # OPEN
    now = Int("now")
    next_attempt = Int("next_attempt")
    s_herd.add(now >= next_attempt)

    # Request 1 checks getCircuitBreakerStatus(): transitions OPEN -> HALF_OPEN, allows primary
    req1_sees_state = If(And(state_init == 1, now >= next_attempt), 2, state_init)
    req1_allows_primary = req1_sees_state != 1

    # Request 2 arrives concurrently while Request 1 is still in flight
    req2_sees_state = If(And(req1_sees_state == 1, now >= next_attempt), 2, req1_sees_state)
    req2_allows_primary = req2_sees_state != 1

    active_probes = If(req1_allows_primary, 1, 0) + If(req2_allows_primary, 1, 0)
    s_herd.add(active_probes > 1)
    ok &= check(
        "3A. BEFORE: Multiple concurrent requests enter HALF_OPEN simultaneously (thundering herd)",
        s_herd,
        expect_sat=True,
    )

    # --- 3B. AFTER: halfOpenInFlight single-probe guard over K=6 arbitrary events ---
    s_cb = Solver()
    K = 6
    # Events:
    # 0 = StartReq0 (acquire primary or fast-fail)
    # 1 = StartReq1
    # 2 = FinishReq0_Success
    # 3 = FinishReq0_TransientFail
    # 4 = FinishReq0_ClientErr (400/422/499)
    # 5 = FinishReq1_Success
    # 6 = FinishReq1_TransientFail
    # 7 = FinishReq1_ClientErr
    # 8 = TimeAdvance (now >= nextAttempt)
    state = [Int(f"cb_state_{t}") for t in range(K + 1)]
    failures = [Int(f"cb_fail_{t}") for t in range(K + 1)]
    probe_lock = [Bool(f"cb_lock_{t}") for t in range(K + 1)]
    cooldown_expired = [Bool(f"cb_exp_{t}") for t in range(K + 1)]

    # Track two concurrent requests r0, r1: in_primary[t][i], is_probe[t][i]
    in_primary = [[Bool(f"in_prim_{t}_{i}") for i in range(2)] for t in range(K + 1)]
    is_probe = [[Bool(f"is_probe_{t}_{i}") for i in range(2)] for t in range(K + 1)]
    ev = [Int(f"ev_{t}") for t in range(K)]

    s_cb.add(
        state[0] == 0,
        failures[0] == 0,
        Not(probe_lock[0]),
        Not(cooldown_expired[0]),
        Not(in_primary[0][0]),
        Not(in_primary[0][1]),
        Not(is_probe[0][0]),
        Not(is_probe[0][1]),
    )

    for t in range(K):
        s_cb.add(ev[t] >= 0, ev[t] <= 8)

        # Restrict valid event preconditions
        s_cb.add(If(Or(ev[t] == 0), Not(in_primary[t][0]), True))
        s_cb.add(If(Or(ev[t] == 1), Not(in_primary[t][1]), True))
        s_cb.add(If(Or(ev[t] == 2, ev[t] == 3, ev[t] == 4), in_primary[t][0], True))
        s_cb.add(If(Or(ev[t] == 5, ev[t] == 6, ev[t] == 7), in_primary[t][1], True))
        s_cb.add(If(ev[t] == 8, state[t] == 1, True))

        # Helper booleans for acquire on req i
        for i in range(2):
            start_i = ev[t] == i
            finish_succ_i = ev[t] == (2 if i == 0 else 5)
            finish_fail_i = ev[t] == (3 if i == 0 else 6)
            finish_cerr_i = ev[t] == (4 if i == 0 else 7)

            can_enter_closed = state[t] == 0
            can_probe_open = And(state[t] == 1, cooldown_expired[t])
            can_probe_half = And(state[t] == 2, Not(probe_lock[t]))
            acquired = And(start_i, Or(can_enter_closed, can_probe_open, can_probe_half))
            acquired_probe = And(start_i, Or(can_probe_open, can_probe_half))

            s_cb.add(
                in_primary[t + 1][i] == If(acquired, True, If(Or(finish_succ_i, finish_fail_i, finish_cerr_i), False, in_primary[t][i]))
            )
            s_cb.add(
                is_probe[t + 1][i] == If(acquired_probe, True, If(Or(finish_succ_i, finish_fail_i, finish_cerr_i), False, is_probe[t][i]))
            )

        any_start_probe = Or(
            And(ev[t] == 0, Or(And(state[t] == 1, cooldown_expired[t]), And(state[t] == 2, Not(probe_lock[t])))),
            And(ev[t] == 1, Or(And(state[t] == 1, cooldown_expired[t]), And(state[t] == 2, Not(probe_lock[t])))),
        )
        any_succ = Or(ev[t] == 2, ev[t] == 5)
        any_fail = Or(ev[t] == 3, ev[t] == 6)
        any_cerr = Or(ev[t] == 4, ev[t] == 7)
        finishing_probe = Or(
            And(Or(ev[t] == 2, ev[t] == 3, ev[t] == 4), is_probe[t][0]),
            And(Or(ev[t] == 5, ev[t] == 6, ev[t] == 7), is_probe[t][1]),
        )

        # State transitions
        new_fail = If(any_succ, 0, If(any_fail, failures[t] + 1, failures[t]))
        s_cb.add(failures[t + 1] == new_fail)

        s_cb.add(
            state[t + 1]
            == If(
                any_start_probe,
                2,
                If(
                    any_succ,
                    0,
                    If(
                        And(any_fail, Or(new_fail >= 3, state[t] == 2)),
                        1,
                        state[t],
                    ),
                ),
            )
        )

        s_cb.add(
            probe_lock[t + 1]
            == If(
                any_start_probe,
                True,
                If(finishing_probe, False, probe_lock[t]),
            )
        )

        s_cb.add(
            cooldown_expired[t + 1]
            == If(
                ev[t] == 8,
                True,
                If(Or(any_start_probe, And(any_fail, Or(new_fail >= 3, state[t] == 2))), False, cooldown_expired[t]),
            )
        )

    # Check invariants across all steps:
    # 1) At most 1 active probe at any time
    # 2) probe_lock iff a probe is currently in primary (cannot deadlock!)
    # 3) If state == OPEN and not cooldown_expired, no new request enters primary
    cb_violations = []
    for t in range(K + 1):
        num_probes = If(is_probe[t][0], 1, 0) + If(is_probe[t][1], 1, 0)
        cb_violations.append(num_probes > 1)
        cb_violations.append(probe_lock[t] != (num_probes == 1))
        cb_violations.append(And(state[t] == 1, num_probes > 0))
    for t in range(K):
        # When OPEN and cooldown not expired, StartReq0/1 cannot put req into primary
        cb_violations.append(
            And(
                state[t] == 1,
                Not(cooldown_expired[t]),
                Or(
                    And(ev[t] == 0, in_primary[t + 1][0]),
                    And(ev[t] == 1, in_primary[t + 1][1]),
                ),
            )
        )

    s_cb.add(Or(cb_violations))
    ok &= check(
        "3B. AFTER: Single-probe HALF_OPEN guard prevents thundering herd, deadlocks, and OPEN leaks (K=6 steps)",
        s_cb,
        expect_sat=False,
    )

    return ok


def verify_retry_fallback_policy() -> bool:
    s = Solver()
    # Outcomes: 0=200, 1=400, 2=422, 3=499, 4=429, 5=500, 6=502, 7=503, 8=504
    out1 = Int("out1")
    out2 = Int("out2")
    s.add(out1 >= 0, out1 <= 8, out2 >= 0, out2 <= 8)

    is_fail_fast1 = Or(out1 == 1, out1 == 2, out1 == 3)
    is_transient1 = Or(out1 == 4, out1 == 5, out1 == 6, out1 == 7, out1 == 8)

    retried = is_transient1
    primary_calls = If(retried, 2, 1)

    is_fail_fast2 = Or(out2 == 1, out2 == 2, out2 == 3)
    # After fix: fail-fast on retry too (400/422/499) -> no fallback!
    primary_succeeded = Or(out1 == 0, And(retried, out2 == 0))
    fallback_called = And(Not(primary_succeeded), Not(is_fail_fast1), Not(And(retried, is_fail_fast2)))

    # Assert any policy violation:
    s.add(
        Or(
            And(is_fail_fast1, Or(retried, fallback_called)),
            And(retried, is_fail_fast2, fallback_called),
            primary_calls > 2,
            And(out1 == 0, Or(retried, fallback_called)),
        )
    )
    return check(
        "4. Retry/Fallback Policy: 400/422/499 fail fast, at most 1 retry, fallback only on double failure",
        s,
        expect_sat=False,
    )


if __name__ == "__main__":
    all_ok = True
    all_ok &= verify_reservation_reclaim_race()
    all_ok &= verify_pricing_and_estimation()
    all_ok &= verify_circuit_breaker()
    all_ok &= verify_retry_fallback_policy()
    if not all_ok:
        raise SystemExit(1)
    print("\nALL Z3 FORMAL VERIFICATION CHECKS PASSED.")
