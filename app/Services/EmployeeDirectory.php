<?php

namespace App\Services;

use Illuminate\Database\QueryException;
use Illuminate\Support\Arr;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Log;

class EmployeeDirectory
{
    private const TTL_DAYS = 30;
    private const TABLE = 'masterlist_cache';

    private const DISPLAY_COLUMNS = [
        'EMPLOYID',
        'EMPNAME',
        'FIRSTNAME',
        'LASTNAME',
        'JOB_TITLE',
        'DEPARTMENT',
        'PRODLINE',
        'STATION',
        'EMPPOSITION',
        'EMAIL',
        'DATEHIRED',
        'ACCSTATUS',
    ];

    public function __construct(private MasterlistEmployees $masterlist) {}

    /** Live lookup; falls back to cache only if masterlist is unreachable. */
    public function find(string $empId): ?object
    {
        try {
            $row = $this->masterlist->profile()->where('e.employid', $empId)->first();

            if ($row) {
                $row->PASSWRD = DB::connection('masterlist')
                    ->table('login')
                    ->where('EMPLOYID', $empId)
                    ->value('PASSWRD');
            }
        } catch (\Throwable $e) {
            // SQLSTATE class 42 = bad SQL / missing column or table: a bug, not an outage
            if ($e instanceof QueryException && str_starts_with((string) $e->getCode(), '42')) {
                throw $e;
            }

            Log::warning('Masterlist unreachable, using cache', ['error' => $e->getMessage()]);
            return $this->fromCache($empId);
        }

        if (! $row) {
            // Masterlist is up and says no active employee -> evict
            $this->forget($empId);
            return null;
        }

        $row->from_cache = false;
        return $row;
    }

    private static function isSha256(string $stored): bool
    {
        return (bool) preg_match('/^[a-f0-9]{64}$/i', $stored);
    }

    public static function isHashed(string $stored): bool
    {
        return self::isSha256($stored) || ! empty(password_get_info($stored)['algo']);
    }

    /** Encodes a new password in the same format as the stored one. */
    public static function encodeLike(string $stored, string $plain): string
    {
        if (self::isSha256($stored)) {
            return hash('sha256', $plain);
        }

        return self::isHashed($stored) ? Hash::make($plain) : $plain;
    }

    public function passwordMatches(object $employee, string $input): bool
    {
        $stored = (string) ($employee->PASSWRD ?? '');

        if ($stored === '') {
            return false;
        }

        if (self::isSha256($stored)) {
            return hash_equals(strtolower($stored), hash('sha256', $input));
        }

        return self::isHashed($stored)
            ? password_verify($input, $stored)
            : hash_equals($stored, $input);
    }

    /** Call after a successful live login. */
    public function remember(object $employee): void
    {
        $password = (string) ($employee->PASSWRD ?? '');

        if ($password === '') {
            return;
        }

        try {
            DB::table(self::TABLE)->updateOrInsert(
                ['emp_id' => $employee->EMPLOYID],
                [
                    // never hash a hash: cached logins would always fail
                    'password_hash' => self::isHashed($password) ? $password : Hash::make($password),
                    'payload'       => json_encode(Arr::only((array) $employee, self::DISPLAY_COLUMNS), JSON_INVALID_UTF8_SUBSTITUTE),
                    'cached_at'     => now(),
                ]
            );
        } catch (\Throwable $e) {
            Log::error('Failed to cache employee', ['error' => $e->getMessage()]);
        }
    }

    public function forget(string $empId): void
    {
        try {
            DB::table(self::TABLE)->where('emp_id', $empId)->delete();
        } catch (\Throwable $e) {
            Log::error('Failed to evict cached employee', ['error' => $e->getMessage()]);
        }
    }

    private function fromCache(string $empId): ?object
    {
        $row = DB::table(self::TABLE)
            ->where('emp_id', $empId)
            ->where('cached_at', '>=', now()->subDays(self::TTL_DAYS))
            ->first();

        if (! $row) {
            return null;
        }

        return (object) array_merge(
            json_decode($row->payload, true) ?? [],
            ['PASSWRD' => $row->password_hash, 'from_cache' => true]
        );
    }
}
