<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Plain value copied from qdn machine_list.machine_num. No id, no foreign key: it lives in another DB.
        Schema::table('lot_stagings', function (Blueprint $table) {
            $table->string('machine_num', 50)->nullable()->after('withdrawer_id');
        });
    }

    public function down(): void
    {
        Schema::table('lot_stagings', function (Blueprint $table) {
            $table->dropColumn('machine_num');
        });
    }
};
