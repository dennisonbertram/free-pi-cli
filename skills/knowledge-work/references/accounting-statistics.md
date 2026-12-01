# Accounting and statistics

## Accounting

- Put the business basis in the contract. Specify the cutoff and whether it is inclusive, currency and amount scale, sign conventions, opening balance, eligible event statuses, how reversals apply, and whether rounding occurs per item or at a total.
- Name the editable inputs and authoritative ledgers. Reconcile workbook formula results with the reported JSON totals and independently test the roll-forward against source records. An error copied from a workbook to JSON can satisfy file agreement.
- Before applying an aging reserve checker, match the aging basis, bands, rates, credit recognition, and rounding. A task with dated credits and reversals requires its own eligibility and aggregation rules. Verify public sources with a compatible source-to-JSON check if recalculation is unavailable. Record the workbook behavior as unverified.

## Statistical analysis

- Bind the estimand, population, weights, units, missingness rules, and correction before choosing a checker. Name nullable outputs and conditions that make them undefined.
- If `deliver/analysis.py` must emit the same result as `deliver/results.json`, compare stdout on the public input. Replaying on independent changed data checks whether the method generalizes beyond the saved result.
- For segmented OLS with unadjusted Bartlett covariance and irregular observations, use actual calendar-day gaps if the brief calls for them. Check `$.jump_hac_se_units` in response units and `$.slope_hac_se_units_per_day` in response units per day. A small-sample covariance correction changes the expected standard errors. Use a checker that implements the requested correction or keep that assertion unverified.
- Select tests that expose the method choice, such as gaps for calendar lags, equal-cutoff ties for revision logic, and one or both unsupported arms for partial identification. Use correct boundary cases to confirm that the checker declines incompatible methods.
