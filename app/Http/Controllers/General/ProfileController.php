<?php

namespace App\Http\Controllers\General;

use App\Http\Controllers\Controller;
use App\Services\EmployeeDirectory;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Log;
use Inertia\Inertia;

class ProfileController extends Controller
{
    public function index(EmployeeDirectory $directory)
    {
        $profile = session('emp_data');

        if ($profile) {
            $employee = $directory->find($profile['emp_id']); // live, or cached if masterlist is down

            if ($employee) {
                $profile['EMAIL']     = $employee->EMAIL ?? null;
                $profile['DATEHIRED'] = $employee->DATEHIRED ?? null;
            }
        }

        return Inertia::render('Profile', ['profile' => $profile]);
    }

    public function changePassword(Request $request, EmployeeDirectory $directory)
    {
        $credentials = $request->validate([
            'current_password' => 'required',
            'new_password'     => 'required|confirmed',
        ], [
            'current_password.required' => 'The current password field is required.',
            'new_password.required'     => 'The new password field is required.',
            'new_password.confirmed'    => 'The new password and confirmation do not match.',
        ]);

        $empId = (string) session('emp_data.emp_id');

        try {
            $login  = DB::connection('masterlist')->table('login')->where('EMPLOYID', $empId);
            $stored = (string) (clone $login)->value('PASSWRD');

            if (! $directory->passwordMatches((object) ['PASSWRD' => $stored], $credentials['current_password'])) {
                return back()->withErrors(['current_password' => 'Current password is incorrect.']);
            }

            // Keep the format already stored: other apps may read this same table.
            $new = EmployeeDirectory::isHashed($stored)
                ? Hash::make($credentials['new_password'])
                : $credentials['new_password'];

            $login->update(['PASSWRD' => $new, 'updated_at' => now()]);
        } catch (\Throwable $e) {
            Log::error('Password change failed', ['error' => $e->getMessage()]);
            return back()->withErrors([
                'current_password' => 'Password service is unavailable right now. Please try again later.',
            ]);
        }

        $directory->forget($empId); // next login re-caches the new password

        return back()->with('success', 'Password changed successfully.');
    }
}