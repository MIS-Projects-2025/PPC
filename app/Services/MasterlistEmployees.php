<?php

namespace App\Services;

use Illuminate\Database\Query\Builder;
use Illuminate\Support\Facades\DB;

/**
 * The only place that knows the layout of the new masterlist schema.
 * It returns rows with the old employee_masterlist column names.
 *
 * `login` is deliberately NOT joined: its EMPLOYID is utf8mb4_unicode_ci while employee_details.employid
 * is utf8mb4_0900_ai_ci, and comparing the two columns raises "Illegal mix of collations".
 */
class MasterlistEmployees
{
    /** "LASTNAME, FIRSTNAME M." Check this against the old EMPNAME values. */
    public const NAME_SQL = "TRIM(CONCAT(
        COALESCE(TRIM(e.lastname), ''), ', ', COALESCE(TRIM(e.firstname), ''),
        CASE WHEN COALESCE(TRIM(e.middlename), '') = '' THEN ''
             ELSE CONCAT(' ', LEFT(TRIM(e.middlename), 1), '.') END
    ))";

    /** One row per active employee. */
    public function active(): Builder
    {
        return DB::connection('masterlist')
            ->table('employee_details as e')
            ->where('e.accstatus', '1')
            // employee_details.employid is not unique: take the newest record only
            ->whereRaw('e.id = (SELECT MAX(x.id) FROM employee_details x WHERE x.employid = e.employid)');
    }

    /** Adds the joins and columns needed for a full employee profile. */
    public function profile(): Builder
    {
        $query = $this->active()
            ->leftJoin('employee_position as ep', 'ep.employid', '=', 'e.employid')
            ->leftJoin('position as p', 'p.id', '=', 'ep.empposition_id')
            ->leftJoin('employee_production_line as epl', 'epl.employid', '=', 'e.employid')
            ->leftJoin('prod_lines as pl', 'pl.id', '=', 'epl.prodline_id')
            ->leftJoin('employee_station as es', 'es.employid', '=', 'e.employid')
            ->leftJoin('stations as st', 'st.id', '=', 'es.station_id');

        // These two can hold several rows per employee: join the latest one only.
        foreach (['employee_department' => 'ed', 'employee_employement_details' => 'emp'] as $table => $alias) {
            $query->leftJoin("{$table} as {$alias}", fn ($join) => $join
                ->on("{$alias}.employid", '=', 'e.employid')
                ->whereRaw("{$alias}.id = (SELECT MAX(y.id) FROM {$table} y WHERE y.employid = e.employid)"));
        }

        return $query
            ->leftJoin('department as dep', 'dep.id', '=', 'ed.department_id')
            ->select([
                'e.employid as EMPLOYID',
                'e.firstname as FIRSTNAME',
                'e.lastname as LASTNAME',
                'e.email as EMAIL',
                'e.accstatus as ACCSTATUS',
                'p.emp_position_name as JOB_TITLE',
                'ep.empposition_id as EMPPOSITION',
                'dep.dep_name as DEPARTMENT',
                'pl.pl_name as PRODLINE',
                'st.station_name as STATION',
                'emp.date_hired as DATEHIRED',
            ])
            ->selectRaw(self::NAME_SQL . ' as EMPNAME');
    }

    /** @return array<string, string> EMPLOYID => EMPNAME (inactive employees included, for history) */
    public function names(array $ids): array
    {
        if (! $ids) {
            return [];
        }

        return DB::connection('masterlist')
            ->table('employee_details as e')
            ->whereIn('e.employid', array_map('strval', $ids))
            ->orderBy('e.id') // newest record wins in pluck()
            ->select('e.employid')
            ->selectRaw(self::NAME_SQL . ' as EMPNAME')
            ->pluck('EMPNAME', 'employid')
            ->all();
    }
}
