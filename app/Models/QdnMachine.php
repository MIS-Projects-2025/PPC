<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\Relations\HasOne;

class QdnMachine extends Model
{
    use HasFactory;

    protected $connection = 'qdn_new_db';
    protected $table = 'machine_list';

    const CREATED_AT = 'date_created';
    const UPDATED_AT = 'date_updated';

    protected $fillable = [
        'machine_num',
        'model',
        'machine_platform',
        'machine_feed_type',
        'pmnt_no',
        'cn_no',
        'serial',
        'machine_manufacturer',
        'status',
        'manufactured_date',
        'location',
        'factory',
        'oem',
        'dimension',
        'input_voltage',
        'phase',
        'hz',
        'amp',
        'age',
        'ownership',
        'created_by',
        'updated_by',
    ];

    protected $casts = [
        'date_created' => 'datetime',
        'date_updated' => 'datetime',
    ];

    // this might be misplaced lol
    public function machine()
    {
        return $this->belongsTo(QdnMachine::class, 'machine_id');
    }

    // NOTE: Temporary disable active filtration because the source table data is not reliable.
    // Some status values are also unknown to me.
    // what the heck are these even:
    // Active
    // Transferred Machine
    // IN-ACTIVE
    // Write-Off
    // FOR QUALIFICATION
    public function scopeActive($query)
    {
        // return $query->whereRaw('LOWER(status) = ?', ['active']);
        return $query; // no-op
    }

    /**
     * Get all capacity history for this machine.
     */
    public function capacities(): HasMany
    {
        return $this->hasMany(MachineCapacity::class, 'machine_id', 'id');
    }

    /**
     * Get the current active capacity record.
     */
    public function currentCapacity(): HasOne
    {
        return $this->hasOne(MachineCapacity::class, 'machine_id', 'id')
            ->whereNull('effective_to');
    }

    /**
     * Get all dedicated parts for this machine.
     */
    public function dedicatedParts(): HasMany
    {
        return $this->hasMany(MachineDedicatedParts::class, 'machine_id', 'id');
    }
}
